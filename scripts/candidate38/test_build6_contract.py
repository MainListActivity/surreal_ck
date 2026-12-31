"""Offline, synthetic-only validation of candidate review contracts."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest

from build6_observation import alive_roles, capture_status, connection_states, expected_minutes, meeting_target, publish_capture_status
from build6_packages import BUILD, VERSION, frozen, validate


class Build6Contract(unittest.TestCase):
    def fixture(self, root):
        manifest={
            "version": VERSION, "build": BUILD, "candidate_sha": "1"*40,
            "desktop_run": 12345, "android_run": 12346,
            "sha256": {p:hashlib.sha256(b"synthetic package").hexdigest() for p in ("linux","windows","macos","android")},
        }
        path=root/"manifest.json"
        path.write_text(json.dumps(manifest))
        return manifest,path

    def test_empty_references_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _,path=self.fixture(Path(tmp))
            path.write_text(json.dumps({"version":VERSION,"build":BUILD,"candidate_sha":None}))
            with self.assertRaisesRegex(ValueError,"not frozen"):
                frozen(path)

    def test_reject_retired_build_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            data,path=self.fixture(Path(tmp))
            data["desktop_run"]=52928039814
            path.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError,"wrong desktop"):
                frozen(path)
            data["desktop_run"]=12345
            data["android_run"]=52928040771
            path.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError,"wrong Android"):
                frozen(path)

    def test_exact_package_hash_and_desktop_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            data,path=self.fixture(root)
            data=frozen(path)
            (root/"Jiji-linux-x64.tar.gz").write_bytes(b"synthetic package")
            (root/"candidate.json").write_text(json.dumps({"version":VERSION,"build":BUILD,"commit":data["candidate_sha"],"platform":"linux"}))
            validate("linux",root,data)
            (root/"candidate.json").write_text(json.dumps({"version":VERSION,"build":5,"commit":data["candidate_sha"],"platform":"linux"}))
            with self.assertRaisesRegex(ValueError,"provenance mismatch"):
                validate("linux",root,data)
            (root/"Jiji-linux-x64.tar.gz").write_bytes(b"wrong")
            with self.assertRaisesRegex(ValueError,"digest mismatch"):
                validate("linux",root,data)

    def test_official_meeting_target_only(self):
        self.assertTrue(meeting_target("https://l.maplayer.top/w/synthetic/meeting"))
        self.assertFalse(meeting_target("https://l.maplayer.top/w/synthetic"))
        self.assertFalse(meeting_target("https://l.maplayer.top.invalid/w/synthetic/meeting"))
        self.assertFalse(meeting_target("http://l.maplayer.top/w/synthetic/meeting"))
        self.assertFalse(meeting_target("https://l.maplayer.top:9999/w/synthetic/meeting"))
        self.assertFalse(meeting_target("https://l.maplayer.top/w/synthetic/meeting/fake"))

    def test_real_connection_headings_fail_unknown(self):
        lines=["连接 1 · 测试b · 已连接","连接 2 · 测试c · 尚未连接",
               "请选择已连接且支持群聊的成员"]
        self.assertEqual(connection_states(lines,"a"),{"b":"connected","c":"not-connected"})
        self.assertEqual(connection_states(lines+["连接 1 · 测试b · 尚未连接"],"a"),
                         {"b":"unknown","c":"not-connected"})
        self.assertEqual(connection_states(["尚未确认成员","已连接"],"a"),{"b":"unknown","c":"unknown"})
        self.assertEqual(connection_states(["连接 1 · 测试b · 尚未连接","网络中断，正在自动重连","连接 2 · 测试c · 已连接"],"a"),
                         {"b":"reconnecting","c":"connected"})

    def test_first_capture_result_never_overwritten_by_late_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            self.assertIsNone(capture_status(root,"a"))
            self.assertTrue(publish_capture_status(root,"a",{"state":"unavailable","reason":"fixture"}))
            self.assertFalse(publish_capture_status(root,"a",{"state":"captured","screenshot":"late.png"}))
            self.assertEqual(capture_status(root,"a"),{"state":"unavailable","reason":"fixture"})

    @unittest.skipUnless(Path("/proc").is_dir(),"same Linux runner only")
    def test_alive_observation_uses_real_process_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"group-pid-a").write_text(str(os.getpid()))
            self.assertEqual(alive_roles(root),{"a":True,"b":False,"c":False})

    def test_local_minutes_not_utc_and_dst(self):
        from datetime import datetime,timezone
        moment=datetime(2027,1,1,0,0,tzinfo=timezone.utc).timestamp()
        self.assertEqual(expected_minutes(moment,moment,"America/Phoenix",True),{"2026-12-31 17:00"})
        self.assertEqual(expected_minutes(moment,moment,"Asia/Shanghai",True),{"2027-01-01 08:00"})
        spring=datetime(2026,3,8,7,0,tzinfo=timezone.utc).timestamp()
        self.assertEqual(expected_minutes(spring-1,spring,"America/New_York"),{"01:59","03:00"})


if __name__=="__main__":
    unittest.main()
