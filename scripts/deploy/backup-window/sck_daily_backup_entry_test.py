#!/usr/bin/env python3
"""v1 ↔ v3 每日备份入口等价性测试。

v1 是主机-only 脚本（不在仓库）；本测试把用户验收的四条 v1 语义固化为对
v3 入口（sck-surrealdb-daily-backup，纯屏障方案 A）的契约断言，防止回退：
1. 备份进程以 ubuntu 运行（su），编排器以 root 运行；
2. fork SHA 每次从 capabilities 实时读取，禁止静态 pin 文件；
3. 回执三件套：backup-<UTC>.json + latest.json，stdout 回执原文，0600；
4. notify 标记在 ubuntu 可写专用目录；锁与 v1 同路径防并行。
另验证 bash 语法与编排器 CLI 切分真实可运行。
"""

import re
import subprocess
import unittest
from pathlib import Path

ENTRY = Path(__file__).parent / "sck-surrealdb-daily-backup"


class EntryEquivalenceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = ENTRY.read_text()

    def test_bash_syntax_valid(self):
        result = subprocess.run(["bash", "-n", str(ENTRY)], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    # ---- 1. 身份：备份 ubuntu、编排 root ----
    def test_backup_runs_as_ubuntu_via_su(self):
        self.assertIn("/bin/su -s /bin/bash ubuntu -c", self.src)
        # 编排器在 su 之外（root 身份）
        orchestrator = self.src.index("sck_backup_quiesce.py run")
        su = self.src.index("/bin/su -s /bin/bash ubuntu")
        self.assertLess(orchestrator, su)

    def test_orchestrator_not_inside_inner_branch(self):
        inner = self.src.index('if [ "${1:-}" = "--inner" ]')
        inner_end = self.src.index("fi\n", inner)
        self.assertNotIn("sck_backup_window.py", self.src[inner:inner_end])

    # ---- 2. fork SHA 实时读取 ----
    def test_git_sha_from_live_capabilities(self):
        self.assertIn('curl -fsS "$ENDPOINT/capabilities"', self.src)
        self.assertIn('"build"]["git_sha"]', self.src)
        # 禁止静态 pin 文件回退
        self.assertNotIn("backup-fork-sha", self.src)
        self.assertNotIn("BACKUP_GIT_SHA_FILE", self.src)

    # ---- 3. 回执三件套 ----
    def test_receipts_written_ubuntu_side(self):
        inner = self.src.index('if [ "${1:-}" = "--inner" ]')
        inner_end = self.src.index("fi\n", inner)
        body = self.src[inner:inner_end]
        self.assertIn("$RECEIPTS/backup-$TS.json", body)
        self.assertIn("$RECEIPTS/latest.json", body)
        self.assertIn('date -u +%Y%m%dT%H%M%SZ', body)
        # 内容为备份 stdout 原文（cp 而非改写）
        self.assertIn('cp "$STDOUT_JSON"', body)
        # 0600 且原子 mv（先临时文件再改名）
        self.assertEqual(len(re.findall(r"chmod 0600", body)), 2)
        self.assertEqual(len(re.findall(r"\bmv ", body)), 2)
        # root 侧不得再写回执（避免属主/权限漂移）
        after = self.src[inner_end:]
        self.assertNotIn("$RECEIPTS/backup-", after)

    def test_receipts_dir_matches_v1(self):
        self.assertIn("RECEIPTS=/var/lib/surreal-ck-backup/receipts", self.src)

    # ---- 4. notify 专用目录 + v1 同锁 ----
    def test_notify_in_ubuntu_writable_run_dir(self):
        self.assertIn("RUN_DIR=/run/surreal-ck-backup", self.src)
        self.assertIn('NOTIFY="$RUN_DIR/export-complete"', self.src)
        # root 侧建立 ubuntu 0700 目录
        self.assertIn("install -d -m 0700 -o ubuntu -g ubuntu", self.src)
        # 不得写 /run 根下
        self.assertNotIn("NOTIFY=/run/", self.src)

    def test_lock_matches_v1(self):
        self.assertIn("/run/lock/surrealdb-offsite-backup.lock", self.src)

    # ---- 5. 生产路径硬编码（v1 等价，不做模板手填）----
    def test_production_paths_hardcoded(self):
        for path in (
            "/etc/surreal-ck-backup/root-credentials.json",
            "/var/lib/surreal-ck-backup/scratch",
            "/etc/surreal-ck-backup/offsite-backup-cert.pem",
            "/etc/surreal-ck-backup/rclone-rw.conf",
            "offsite:surreal-ck-offsite-backup/surrealdb",
        ):
            self.assertIn(path, self.src)
        # env 模板机制已废弃
        self.assertNotIn("backup-window.env", self.src)

    def test_receipt_dir_passed_and_provisioned(self):
        # dot #646 巡检回执：--receipt-dir 必须传入且路径正确；两套回执并存
        self.assertIn("--receipt-dir /var/lib/surrealdb-offsite-backup-receipts", self.src)
        # 原有 v1 回执三件套不得被替代
        self.assertIn("RECEIPTS=/var/lib/surreal-ck-backup/receipts", self.src)
        # root 侧按 runbook 属主/权限幂等创建（ubuntu:ubuntu 2750）
        self.assertIn("install -d -m 2750 -o ubuntu -g ubuntu /var/lib/surrealdb-offsite-backup-receipts", self.src)

    def test_notify_flag_passed_to_backup(self):
        self.assertIn('--notify-export-complete "$NOTIFY"', self.src)
        # 归档发布门——offsite 备份必须携带放行要求，未获父进程
        # 显式放行的归档不上传、不落回执
        self.assertIn('--require-approval "$NOTIFY.approved"', self.src)


class ShebangDirectExecTest(unittest.TestCase):
    """主机按路径直接执行（不经 python3 前缀）必须可运行——
    `#!/usr/bin/env python3 -I` 在 Linux 下内核把 'python3 -I' 整串作为 env 的
    单个参数，必然 127。本测试按安装后的真实调用方式执行，防回退。"""

    REPO = Path(__file__).resolve().parents[3]

    def _direct_exec(self, script, *argv):
        import tempfile
        import shutil
        import os
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / script.name
            shutil.copy(script, copy)
            os.chmod(copy, 0o755)
            return subprocess.run([str(copy), *argv], capture_output=True, timeout=30)

    def test_orchestrator_direct_exec_help(self):
        script = Path(__file__).parent / "sck_backup_window.py"
        result = self._direct_exec(script, "--help")
        self.assertEqual(result.returncode, 0,
                         f"直接执行失败（rc={result.returncode}）：{result.stderr.decode()[:200]}")
        self.assertIn("fence", result.stdout.decode())

    def test_fingerprint_tool_direct_exec_help(self):
        script = self.REPO / "scripts/deploy/origin-runtime-fingerprint.py"
        result = self._direct_exec(script, "--help")
        self.assertEqual(result.returncode, 0,
                         f"直接执行失败（rc={result.returncode}）：{result.stderr.decode()[:200]}")

    def test_no_env_shebang_with_args_in_deploy_scripts(self):
        """全仓扫描：env shebang 携带参数的写法在 Linux 必炸，禁止新增。"""
        offenders = []
        for script in (self.REPO / "scripts").rglob("*"):
            if not script.is_file() or script.suffix in (".pyc",):
                continue
            try:
                first = script.open("rb").readline().decode("utf-8", "replace").strip()
            except OSError:
                continue
            if first.startswith("#!/usr/bin/env ") and len(first.split()) > 2:
                offenders.append(f"{script.relative_to(self.REPO)}: {first}")
        self.assertEqual(offenders, [], "env shebang 携带参数（Linux 必炸）：" + "; ".join(offenders))


class QuiesceEntryTest(unittest.TestCase):
    """入口必须把数据库写静止屏障参数传给编排器——事件驱动的在途写终结
    取代固定沉降窗口（算术已被 tikv 常量证伪）。"""

    ENTRY = Path(__file__).parent / "sck-surrealdb-daily-backup"

    def test_entry_passes_quiesce(self):
        content = self.ENTRY.read_text()
        self.assertIn("--quiesce-credentials /etc/surreal-ck-backup/root-credentials.json", content,
                      "入口未传 quiesce root 凭证——写静止屏障不会激活，在途写无终结保证")
        self.assertIn("--quiesce-timeout 30", content, "屏障超时默认值缺失/被改")
        self.assertIn("--quiesce-lease 300", content, "屏障租约默认值缺失/被改")
        self.assertIn("--hard-cap 20", content, "写暂停硬上限缺失/被改——超过心跳老化阈值会有恢复噪音")

    def test_entry_no_longer_uses_fixed_settle(self):
        content = self.ENTRY.read_text()
        exec_lines = [line for line in content.splitlines() if line.strip().startswith("exec ")
                      or "--settle-seconds" in line]
        self.assertNotIn("--settle-seconds", "\n".join(exec_lines),
                         "固定沉降算术已证伪，入口不得再传 settle 窗口")


if __name__ == "__main__":
    unittest.main()
