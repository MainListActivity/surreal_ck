"""Normal local HTTP acquisition only: bounded failure, successful retry and no extra attempts."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import os
import textwrap
import tempfile
import threading
import time
import unittest

RETRY = Path(__file__).with_name("retry-network-install.sh")
PAYLOAD = b"ordinary CI download fixture\n"


@contextmanager
def download_server(stall_attempts):
    state = {"requests": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            state["requests"] += 1
            if state["requests"] <= stall_attempts:
                # Send no response during the attempt deadline. No external traffic.
                time.sleep(4)
            try:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(PAYLOAD)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/ordinary-file", state
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class BoundedDownloadTests(unittest.TestCase):
    def run_download(self, stalls):
        with download_server(stalls) as (url, state), tempfile.TemporaryDirectory() as root:
            output = Path(root) / "download"
            start = time.monotonic()
            result = subprocess.run([str(RETRY), "fixture", "2", "1", "--", "curl",
                                     "--fail", "--silent", "--show-error", "--output", str(output), url],
                                    capture_output=True, text=True, timeout=12)
            elapsed = time.monotonic() - start
            return result, elapsed, state["requests"], output.read_bytes() if output.exists() else None

    def test_stalled_download_fails_after_exactly_two_attempts(self):
        result, elapsed, count, payload = self.run_download(2)
        self.assertEqual(result.returncode, 124)
        self.assertEqual(count, 2)
        self.assertLess(elapsed, 8)
        self.assertIsNone(payload)
        self.assertIn("attempt=2/2", result.stderr)
        print(f"permanently stalled: {count} attempts, {elapsed:.3f}s, exit={result.returncode}")

    def test_stalled_first_attempt_can_recover(self):
        result, elapsed, count, payload = self.run_download(1)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(count, 2)
        self.assertEqual(payload, PAYLOAD)
        self.assertLess(elapsed, 8)
        print(f"transient stall: {count} attempts, {elapsed:.3f}s, exit={result.returncode}")

    def test_ordinary_download_is_not_repeated(self):
        result, elapsed, count, payload = self.run_download(0)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(count, 1)
        self.assertEqual(payload, PAYLOAD)
        print(f"ordinary: {count} attempt, {elapsed:.3f}s, exit={result.returncode}")

    def test_ffmpeg_download_retries_but_install_does_not(self):
        # Normal dependency acquisition contract: replace only the OS installer
        # command with a local fixture, never run sudo or change this machine.
        script = RETRY.with_name("install-evidence-ffmpeg.sh")
        for scenario, expected, exit_code in (
            ("ordinary", ["index", "download", "install", "version"], 0),
            ("download-once", ["index", "download", "download", "install", "version"], 0),
            ("download-fails", ["index", "download", "download"], 42),
            ("install-fails", ["index", "download", "install"], 42),
        ):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as root:
                root = Path(root)
                log = root / "steps"
                env = dict(os.environ, PATH=f"{root}:{os.environ['PATH']}",
                           FIXTURE_LOG=str(log), FIXTURE_SCENARIO=scenario)
                stubs = {
                    "sudo": '#!/usr/bin/env bash\nexec "$@"\n',
                    "apt-get": textwrap.dedent('''\
                        #!/usr/bin/env bash
                        set -euo pipefail
                        case " $* " in
                          *" update "*) stage=index ;;
                          *" --download-only install "*) stage=download ;;
                          *" --no-download install "*) stage=install ;;
                          *) exit 99 ;;
                        esac
                        echo "$stage" >> "$FIXTURE_LOG"
                        if [[ $stage == download ]]; then
                          [[ $FIXTURE_SCENARIO != download-fails ]] || exit 42
                          if [[ $FIXTURE_SCENARIO == download-once ]] && [[ $(grep -c '^download$' "$FIXTURE_LOG") == 1 ]]; then exit 42; fi
                        fi
                        if [[ $stage == install && $FIXTURE_SCENARIO == install-fails ]]; then exit 42; fi
                        '''),
                    "ffmpeg": '#!/usr/bin/env bash\necho version >> "$FIXTURE_LOG"\necho "fixture ffmpeg version"\n',
                }
                for name, content in stubs.items():
                    path = root / name
                    path.write_text(content)
                    path.chmod(0o755)
                result = subprocess.run(["bash", str(script)], env=env, capture_output=True,
                                        text=True, timeout=10)
                self.assertEqual(result.returncode, exit_code, result.stderr)
                self.assertEqual(log.read_text().splitlines(), expected)

    def test_invalid_cached_binary_is_rejected_without_download_or_execution(self):
        installer = RETRY.with_name("install-pinned-tikv.sh")
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            (root / "pd-server").write_bytes(PAYLOAD)
            (root / "tikv-server").write_bytes(PAYLOAD)
            result = subprocess.run([str(installer), str(root), "true"],
                                    capture_output=True, text=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("FAILED", result.stdout)
            self.assertNotIn("dependency-install", result.stderr)

    def test_system_transaction_never_retried_with_browser_download(self):
        build = RETRY.with_name("build-production-sites.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "web").mkdir()
            (root / "scripts/ci").mkdir(parents=True)
            wrapper = root / "scripts/ci" / RETRY.name
            wrapper.write_text('#!/bin/bash\necho "$@" >> "$TRACE"\nexit 42\n')
            wrapper.chmod(0o755)
            tool = root / "pnpm"
            tool.write_text('#!/bin/bash\necho "$@" >> "$TRACE"\nexit "$SYSTEM_STATUS"\n')
            tool.chmod(0o755)
            for status in (100, 0):
                trace = root / str(status)
                env = {"PATH": f"{tmp}:/usr/bin:/bin", "TRACE": str(trace), "SYSTEM_STATUS": str(status)}
                result = subprocess.run(["bash", str(build)], cwd=root, env=env, timeout=5)
                self.assertEqual(result.returncode, status or 42)
                expected = ["exec playwright install-deps chromium"]
                if status == 0:
                    expected.append("chromium-full 2 120 -- pnpm exec playwright install chromium")
                self.assertEqual(trace.read_text().splitlines(), expected)

    def test_local_pages_exit_is_classified_without_tool_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "wrangler"
            binary.write_text('#!/bin/bash\n[[ " $* " == *" --port 0 --inspector-port 0 "* ]] || exit 24\n'
                              'echo "bind(): Address already in use hidden-output" >&2\nexit 23\n')
            binary.chmod(0o755)
            result = subprocess.run(["node", str(RETRY.with_name("pages-route-wrangler.mjs"))],
                                    env={**os.environ, "WRANGLER_BIN": str(binary)},
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("site=app exit=23", result.stderr)
            self.assertIn("reason=EADDRINUSE", result.stderr)
            self.assertNotIn("hidden-output", result.stderr)

    def test_invalid_install_contract_does_not_start_command(self):
        result = subprocess.run([str(RETRY), "fixture", "9", "1", "--", "false"], capture_output=True)
        self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
