import json
import runpy
import tempfile
import unittest
from unittest.mock import MagicMock, patch
from pathlib import Path

HERE = Path(__file__).parent
links = runpy.run_path(str(HERE / "app-links.py"))
pair = runpy.run_path(str(HERE / "desktop-pair.py"))


class WorkspaceChecks(unittest.TestCase):
    def test_cert(self):
        cert = links["statement"]("ab" * 32)[0]["target"]
        self.assertEqual(cert["package_name"], "top.maplayer.collaboration")
        self.assertEqual(cert["sha256_cert_fingerprints"], [":".join(["AB"] * 32)])
        for value in ("ab" * 31, "xx" * 32, "", "a:" * 32):
            with self.assertRaises(ValueError):
                links["statement"](value)

    def test_association(self):
        public = links["SITE"].parent
        entries = json.loads(links["SITE"].read_text())
        if entries:
            self.assertEqual(entries, links["statement"](entries[0]["target"]["sha256_cert_fingerprints"][0]))
        self.assertIn("/.well-known/assetlinks.json  /assetlinks.json  200", (public / "_redirects").read_text())
        page = (public / "native/android/callback.html").read_text()
        self.assertNotIn("<script", page)
        self.assertIn('rel="noreferrer"', page)

    def test_wrong_workspace_and_ambiguous_rows(self):
        with patch.dict("sys.modules", {"pyautogui": MagicMock(), "playwright.sync_api": MagicMock()}):
            desktop = runpy.run_path(str(HERE / "desktop-acceptance.py"))
        screen = desktop["Screen"].__new__(desktop["Screen"])
        screen.scale = 1
        def row(label, y):
            return [dict(text=label, left="10", width="40", height="20", top=str(y))]
        screen.lines = {0: row("吉吉客户端合成测试 b", 100)}
        with self.assertRaises(RuntimeError):
            desktop["check_workspace"](screen)
        screen.lines[0] = row("吉吉客户端合成测试 a", 100)
        desktop["check_workspace"](screen)
        screen.lines[1] = row("进入此工作区", 100)
        screen.lines[2] = row("进入此工作区", 154)
        with self.assertRaises(RuntimeError):
            screen.click("进入此工作区")
        screen.click("进入此工作区", "吉吉客户端合成测试a")

    def test_pair_preconditions(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            data = dict(platform="linux", nonce="23456789", role="b", sha256="a" * 64,
                        stage="pending-peer-and-visual-review")
            for key, val in (("nonce", "87654323"), ("role", "a"), ("sha256", "b"*64), ("stage", "workspace")):
                (root / "result.json").write_text(json.dumps(data | {key: val}))
                with self.assertRaises(ValueError):
                    pair["check"](root, "b", data["nonce"], data["sha256"])
            (root / "result.json").write_text(json.dumps(data))
            with self.assertRaises(FileNotFoundError):
                pair["check"](root, "b", data["nonce"], data["sha256"])


if __name__ == "__main__":
    unittest.main()
