from pathlib import Path
import shlex
import subprocess
import sys
import unittest


HERE = Path(__file__).resolve().parent
DIGEST = "sha256:" + "a" * 64


class RenderTests(unittest.TestCase):
    def render(self, **overrides):
        options = {"digest": DIGEST, "storage": "tikv://127.0.0.1:2379", **overrides}
        args = [f"--{name.replace('_', '-')}={value}" for name, value in options.items()]
        return subprocess.run(
            [sys.executable, "-B", str(HERE / "render-surrealdb-dropin.py"), *args],
            capture_output=True, text=True, check=False,
        )

    def test_production_tikv_matches_expected_dropin(self):
        result = self.render(
            storage="tikv://127.0.0.1:32379", memory="6144m",
            env_file="/etc/surrealdb/surrealdb.env",
            tls_dir="/opt/sck-tikv-251-retry2/surreal", log_dir="/opt/sck-tikv-251-retry2/logs",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, (HERE / "fixtures" / "surrealdb-tikv.conf").read_text(encoding="utf-8"))

    def test_exec_start_pre_reset_precedes_renderer_entries(self):
        result = self.render()
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        pre_lines = [index for index, line in enumerate(lines) if line.startswith("ExecStartPre")]
        self.assertGreaterEqual(len(pre_lines), 2)
        self.assertEqual(lines[pre_lines[0]], "ExecStartPre=")
        self.assertTrue(all(lines[index] for index in pre_lines[1:]))

    def test_only_conmon_records_container_logs_for_each_backend(self):
        for storage, extra in (
            ("tikv://127.0.0.1:2379", {}),
            ("rocksdb:/data", {"data_dir": "/var/lib/surrealdb/data"}),
            ("surrealkv:/data", {"data_dir": "/var/lib/surrealdb/data"}),
        ):
            with self.subTest(storage=storage):
                result = self.render(storage=storage, **extra)
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = result.stdout.replace("\\\n", "").splitlines()
                for setting, value in (
                    ("StandardOutput", "null"), ("StandardError", "journal"), ("SyslogIdentifier", "surrealdb"),
                ):
                    self.assertEqual([line for line in lines if line.startswith(f"{setting}=")], [f"{setting}={value}"])
                start = next(line.removeprefix("ExecStart=") for line in lines if line.startswith("ExecStart=/"))
                argv = shlex.split(start)
                for option in ("--log-driver=journald", "--log-opt=tag=surrealdb", "--cgroups=no-conmon", "--attach=stdout"):
                    self.assertEqual([arg for arg in argv if arg.split("=", 1)[0] == option.split("=", 1)[0]], [option])
                self.assertFalse({"--tty", "-t", "--detach", "-d", "-a"}.intersection(argv))

    def test_renders_explicit_host_settings(self):
        result = self.render(memory="8192m", bind="127.0.0.1:18000", storage="tikv://pd.test:2379",
                             env_file="/etc/surrealdb/fixture.env", tls_dir="/opt/fixture/tls",
                             log_dir="/var/log/surrealdb", write_fence_drain="false")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--memory=8192m --memory-swap=8192m", result.stdout)
        self.assertIn("--env-file=/etc/surrealdb/fixture.env", result.stdout)
        self.assertIn("--mount type=bind,src=/opt/fixture/tls,dst=/tls,ro", result.stdout)
        self.assertIn("--mount type=bind,src=/var/log/surrealdb,dst=/logs", result.stdout)
        self.assertIn("--env SURREAL_QUOTA_WRITE_FENCE_DRAIN=false", result.stdout)
        self.assertIn("--bind=127.0.0.1:18000 --no-defaults --allow-net o.maplayer.top --deny-net --allow-funcs --deny-funcs http,file --allow-arbitrary-query record,system --deny-guests tikv://pd.test:2379", result.stdout)

    def test_help_documents_full_quota_rebuild_before_disabling_drain(self):
        result = subprocess.run(
            [sys.executable, "-B", str(HERE / "render-surrealdb-dropin.py"), "--help"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("默认 true", result.stdout)
        help_text = " ".join(result.stdout.split())
        self.assertIn("全库 REBUILD QUOTA", help_text)
        self.assertIn("--write-fence-drain false", help_text)

    def test_rejects_invalid_inputs_before_emitting_a_unit(self):
        for name, value in (
            ("digest", "latest"), ("digest", "sha512:" + "a" * 64),
            ("digest", DIGEST[:-1]), ("digest", DIGEST[:-1] + "g"),
            ("memory", "6143m"), ("memory", "6144"), ("memory", "6144m --privileged"),
            ("storage", "tikv://pd.test:65536"), ("storage", "tikv://user:fake@pd.test:2379"),
            ("storage", "rocksdb:/data"), ("storage", "memory"),
            ("bind", "127.0.0.1:8000\nExecStart=/bin/true"),
            ("env_file", "/etc/surrealdb/%n.env"), ("data_dir", "../data"),
            ("tls_dir", "/opt/tls,ro=false"), ("log_dir", "/var/log/space separated"),
            ("binary", "/opt/surreal --privileged"), ("write_fence_drain", "yes"),
        ):
            with self.subTest(name=name, value=value):
                result = self.render(**{name: value})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
