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

    def test_template_references_generated_vars(self):
        # 单元模板必须引用生成器写出的挂载变量，且 TLS 容器内路径常量一致
        template = PATH.with_name("surrealdb-bg@.service").read_text()
        self.assertIn("--mount ${SURREAL_BG_MOUNT_TLS}", template)
        self.assertIn("--mount ${SURREAL_BG_MOUNT_LOGS}", template)
        self.assertIn("SURREAL_TIKV_TLS_CA_PATH=/tls/ca.pem", template)


if __name__ == "__main__":
    unittest.main()
