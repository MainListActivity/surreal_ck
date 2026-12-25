import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

PATH = Path(__file__).with_name("surrealdb-bg-configure.py")
spec = importlib.util.spec_from_file_location("surrealdb_bg_configure", PATH)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

DIGEST = "sha256:" + "ab" * 32
IMAGE = f"ghcr.io/mainlistactivity/surrealdb-native-quota@{DIGEST}"

DROPIN_90 = f"""[Service]
ExecStart=
ExecStart=/usr/bin/podman run --rm --name surrealdb --pull=never \\
  --env-file=/etc/surrealdb/surrealdb.env \\
  {IMAGE} start --bind 127.0.0.1:8000 tikv://127.0.0.1:32379
"""

DROPIN_99 = f"""[Service]
ExecStartPre=/usr/bin/podman image exists {IMAGE}
ExecStart=
ExecStart=/usr/bin/podman run --rm --name surrealdb --pull=never --network=host \\
  --memory=6144m --memory-swap=6144m \\
  --env-file=/etc/surrealdb/surrealdb.env \\
  --mount type=bind,src=/opt/host-a/surreal,dst=/tls,ro \\
  --mount type=bind,src=/opt/host-a/logs,dst=/logs \\
  {IMAGE} start --bind 127.0.0.1:8000 --no-defaults tikv://127.0.0.1:32379
"""


DROPIN_PRODUCTION_SHAPE = f"""[Service]
ExecStartPre=/usr/bin/podman image exists {IMAGE}
ExecStart=
ExecStart=/usr/bin/podman run --rm --name surrealdb --pull=never --network=host \\
  --memory=6144m --memory-swap=6144m \\
  --env-file=/etc/surrealdb/surrealdb.env \\
  --mount type=bind,src=/opt/host-a/surreal,dst=/tls,ro \\
  --mount type=bind,src=/opt/host-a/logs,dst=/logs \\
  {IMAGE} start --bind 127.0.0.1:8000 --no-defaults tikv://127.0.0.1:32379
ExecStop=/usr/bin/podman stop -t 30 surrealdb
TimeoutStopSec=45s
"""

SECRET_ENV = "SURREAL_USER=root\nSURREAL_PASS=topsecret-value\n"


def make_runner(dropins):
    def runner(args, capture_output, text, check):
        class Proc:
            stdout = " ".join(str(p) for p in dropins)
            returncode = 0
        return Proc()
    return runner


class Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.d90 = self.root / "90-sck-upgrade.conf"
        self.d99 = self.root / "99-sck-tikv-251.conf"
        self.d90.write_text(DROPIN_90)
        self.d99.write_text(DROPIN_99)
        self.env_src = self.root / "surrealdb.env"
        self.env_src.write_text(SECRET_ENV)
        self.out = self.root / "out"
        # parse 用 env-file 路径必须是真实存在的文件——把 fixture 里的路径替换掉
        self.d99.write_text(DROPIN_99.replace("/etc/surrealdb/surrealdb.env", str(self.env_src)))

    def configure(self, color="blue", dropins=None):
        dropins = [self.d90, self.d99] if dropins is None else dropins
        return m.configure(color, out_dir=self.out, runner=make_runner(dropins))

    def test_picks_last_dropin_not_first(self):
        # 90 无挂载、少 ExecStartPre；若误取 90 必然失败或缺挂载
        result = self.configure()
        self.assertEqual(Path(result["source_dropin"]).name, "99-sck-tikv-251.conf")

    def test_unit_env_contents(self):
        self.configure("green")
        text = (self.out / "green.unit.env").read_text()
        self.assertIn(f"SURREAL_BG_IMAGE={IMAGE}", text)
        self.assertIn("SURREAL_BG_PORT=18001", text)
        self.assertIn("SURREAL_BG_MEMORY=6144m", text)
        self.assertIn("SURREAL_BG_STORAGE=tikv://127.0.0.1:32379", text)
        self.assertIn("SURREAL_BG_MOUNT_TLS=type=bind,src=/opt/host-a/surreal,dst=/tls,ro", text)
        self.assertIn("SURREAL_BG_MOUNT_LOGS=type=bind,src=/opt/host-a/logs,dst=/logs", text)

    def test_env_file_live_reference_not_snapshot(self):
        # 实时引用语义：unit.env 记录 env-file 路径；不生成 container.env 快照——
        # 生产修改 /etc/surrealdb/surrealdb.env 后任意一色重启即生效。
        self.configure()
        text = (self.out / "blue.unit.env").read_text()
        self.assertIn(f"SURREAL_BG_ENV_FILE={self.env_src}", text)
        self.assertFalse((self.out / "blue.container.env").exists(),
                         "不得再生成 container.env 快照")

    def test_stale_container_env_removed(self):
        # 旧版快照残留必须清掉，避免与实时路径并存产生歧义
        self.out.mkdir(parents=True, exist_ok=True)
        stale = self.out / "blue.container.env"
        stale.write_text("STALE=1\n")
        self.configure()
        self.assertFalse(stale.exists())

    def test_encoding_injected_when_dropin_lacks_it(self):
        # 生产实证：老 drop-in 只有 DECODING 没有 ENCODING——携带机制不会凭空产生，
        # 必须由生成器按 render 模板值兜底注入，否则大值恢复与写入必失败。
        self.configure("green")
        text = (self.out / "green.extra.env").read_text()
        self.assertIn("SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=16777216", text)

    def test_decoding_injected_when_dropin_lacks_it(self):
        # 读取上限要装得下一批 8 行、每行最大 16MiB。
        self.configure("green")
        text = (self.out / "green.extra.env").read_text()
        self.assertIn("SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE=167772160", text)

    def test_decoding_explicit_value_only_raised(self):
        # 老 drop-in 显式写 16MiB：提到下限；已经更大的值保持不变。
        for value, expected in (("16777216", "167772160"), ("268435456", "268435456")):
            custom = DROPIN_99.replace(
                "--env-file=/etc/surrealdb/surrealdb.env",
                "--env-file=/etc/surrealdb/surrealdb.env \\\n"
                f"  --env SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE={value} \\",
            )
            self.d99.write_text(custom.replace("/etc/surrealdb/surrealdb.env", str(self.env_src)))
            self.configure()
            text = (self.out / "blue.extra.env").read_text()
            self.assertIn(f"SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE={expected}\n", text)
            self.assertEqual(text.count("SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE="), 1)

    def test_mutation_limit_injected_when_dropin_lacks_it(self):
        # v3 引入的单 mutation 预检默认 8MiB——不注入会把生产 15MB 级单值写入打回；
        # 必须与 ENCODING 上限同值兜底（16777216）。
        self.configure("green")
        text = (self.out / "green.extra.env").read_text()
        self.assertIn("SURREAL_TIKV_MUTATION_SIZE_LIMIT=16777216", text)

    def test_mutation_limit_explicit_dropin_value_wins(self):
        custom = DROPIN_99.replace(
            "--env-file=/etc/surrealdb/surrealdb.env",
            "--env-file=/etc/surrealdb/surrealdb.env \\\n"
            "  --env SURREAL_TIKV_MUTATION_SIZE_LIMIT=33554432 \\",
        )
        assert "MUTATION_SIZE_LIMIT=33554432" in custom
        self.d99.write_text(custom.replace("/etc/surrealdb/surrealdb.env", str(self.env_src)))
        self.configure()
        text = (self.out / "blue.extra.env").read_text()
        self.assertIn("SURREAL_TIKV_MUTATION_SIZE_LIMIT=33554432", text)
        self.assertNotIn("MUTATION_SIZE_LIMIT=16777216", text)

    def test_encoding_explicit_dropin_value_wins(self):
        # drop-in 显式存在时以显式值为准——注入只兜底不覆盖。
        custom = DROPIN_99.replace(
            "--env-file=/etc/surrealdb/surrealdb.env",
            "--env-file=/etc/surrealdb/surrealdb.env \\\n"
            "  --env SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=33554432 \\",
        )
        assert "MAX_ENCODING_MESSAGE_SIZE=33554432" in custom
        self.d99.write_text(custom.replace("/etc/surrealdb/surrealdb.env", str(self.env_src)))
        self.configure()
        text = (self.out / "blue.extra.env").read_text()
        self.assertIn("SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=33554432", text)
        self.assertNotIn("MAX_ENCODING_MESSAGE_SIZE=16777216", text)

    def test_output_redacts_env_values(self):
        result = self.configure()
        rendered = str(result)
        self.assertNotIn("topsecret-value", rendered)
        self.assertNotIn("SURREAL_PASS", rendered)

    def test_missing_tls_mount_rejected(self):
        self.d99.write_text(self.d99.read_text().replace(
            "  --mount type=bind,src=/opt/host-a/surreal,dst=/tls,ro \\\n", ""))
        with self.assertRaises(ValueError, msg="缺 /tls 挂载必须失败"):
            self.configure()

    def test_missing_logs_mount_rejected(self):
        self.d99.write_text(self.d99.read_text().replace(
            "  --mount type=bind,src=/opt/host-a/logs,dst=/logs \\\n", ""))
        with self.assertRaises(ValueError):
            self.configure()

    def test_wrong_image_ref_count_rejected(self):
        # 去掉 ExecStartPre 那一行，镜像只剩 1 处
        self.d99.write_text(self.d99.read_text().replace(
            f"ExecStartPre=/usr/bin/podman image exists {IMAGE}\n", ""))
        with self.assertRaises(ValueError):
            self.configure()

    def test_no_dropin_rejected(self):
        with self.assertRaises(ValueError):
            self.configure(dropins=[])


    def test_production_shape_dropin_with_execstop(self):
        # 生产实证 bug：drop-in 在 ExecStart 之后还有 ExecStop/Timeout 行，
        # 存储正则以整个文本末尾为界会失配，prepare 直接失败。
        dp = self.root / "99-production.conf"
        dp.write_text(DROPIN_PRODUCTION_SHAPE.replace("/etc/surrealdb/surrealdb.env", str(self.env_src)))
        result = self.configure(dropins=[dp])
        self.assertIn("tikv://127.0.0.1:32379", (self.out / "blue.unit.env").read_text())
        self.assertEqual(result["mounts"], 2)

    def test_unit_env_has_sole_writer_default(self):
        # 模板 ${SURREAL_BG_SOLE_WRITER} 展开为空串会让容器起不来——unit.env 必须兜底 false
        self.configure()
        text = (self.out / "blue.unit.env").read_text()
        self.assertIn("SURREAL_BG_SOLE_WRITER=false", text)

    def test_template_sole_mechanism(self):
        # 模板：SOLE 经变量展开（不写死 false），且 sole.env 是第二个可选 EnvironmentFile
        template = PATH.with_name("surrealdb-bg@.service").read_text()
        self.assertIn("SURREAL_TIKV_SOLE_CATALOG_WRITER=${SURREAL_BG_SOLE_WRITER}", template)
        self.assertIn("EnvironmentFile=-/etc/surrealdb/blue-green/%i.sole.env", template)
        # 顺序敏感：sole.env 必须在 unit.env 之后（后者覆盖前者才成立）
        unit_pos = template.index("%i.unit.env")
        sole_pos = template.index("%i.sole.env")
        self.assertLess(unit_pos, sole_pos)

    def test_template_references_generated_vars(self):
        # 单元模板必须引用生成器写出的挂载变量，且 TLS 容器内路径常量一致
        template = PATH.with_name("surrealdb-bg@.service").read_text()
        self.assertIn("--mount ${SURREAL_BG_MOUNT_TLS}", template)
        self.assertIn("--mount ${SURREAL_BG_MOUNT_LOGS}", template)
        self.assertIn("SURREAL_TIKV_TLS_CA_PATH=/tls/ca.pem", template)


if __name__ == "__main__":
    unittest.main()
