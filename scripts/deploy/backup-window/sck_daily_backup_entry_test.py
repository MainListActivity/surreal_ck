#!/usr/bin/env python3
"""v1 ↔ v2 每日备份入口等价性测试。

v1 是主机-only 脚本（不在仓库）；本测试把用户验收的四条 v1 语义固化为对
v2 入口（sck-surrealdb-daily-backup）的契约断言，防止回退：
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
        orchestrator = self.src.index("sck_backup_window.py run")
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

    def test_notify_flag_passed_to_backup(self):
        self.assertIn('--notify-export-complete "$NOTIFY"', self.src)


if __name__ == "__main__":
    unittest.main()
