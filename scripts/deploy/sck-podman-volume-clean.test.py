#!/usr/bin/env python3
"""sck-podman-volume-clean 分类逻辑单测。"""
import importlib.util
from pathlib import Path
import time
import unittest

spec = importlib.util.spec_from_file_location(
    "volclean", Path(__file__).with_name("sck-podman-volume-clean.py"))
volclean = importlib.util.module_from_spec(spec)
spec.loader.exec_module(volclean)

ANON = "a" * 64
NOW = time.time()


def vol(name, age_hours):
    created = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(NOW - age_hours * 3600))
    return {"Name": name, "CreatedAt": created + ".000000001Z", "Driver": "local"}


class ClassifyTests(unittest.TestCase):
    def test_anonymous_unreferenced_old_is_deletable(self):
        ok, _ = volclean.classify(vol(ANON, 48), set(), 24, now=NOW)
        self.assertTrue(ok)

    def test_named_volume_never_deletable(self):
        ok, reasons = volclean.classify(vol("mydata", 1000), set(), 24, now=NOW)
        self.assertFalse(ok)
        self.assertIn("非匿名", reasons[0])

    def test_referenced_never_deletable(self):
        ok, _ = volclean.classify(vol(ANON, 1000), {ANON}, 24, now=NOW)
        self.assertFalse(ok)

    def test_too_young_never_deletable(self):
        ok, reasons = volclean.classify(vol(ANON, 2), set(), 24, now=NOW)
        self.assertFalse(ok)
        self.assertIn("年龄", reasons[0])

    def test_unparseable_time_conservatively_skipped(self):
        bad = {"Name": ANON, "CreatedAt": "garbage", "Driver": "local"}
        # inspect 也拿不到有效时间时保守跳过（monkeypatch inspect 返回空）
        orig = volclean.inspect_volume
        volclean.inspect_volume = lambda name: {}
        try:
            ok, reasons = volclean.classify(bad, set(), 24, now=NOW)
        finally:
            volclean.inspect_volume = orig
        self.assertFalse(ok)
        self.assertIn("不可解析", reasons[0])

    def test_boundary_exactly_at_threshold(self):
        # 恰好 24h：不小于阈值即可删（age >= min_age）
        ok, _ = volclean.classify(vol(ANON, 24.5), set(), 24, now=NOW)
        self.assertTrue(ok)
        ok2, _ = volclean.classify(vol(ANON, 23.5), set(), 24, now=NOW)
        self.assertFalse(ok2)

    def test_short_hex_name_is_not_anonymous(self):
        # 63 位或 65 位都不匹配 64 位匿名格式
        for bad in ("a" * 63, "a" * 65, "g" * 64):
            ok, _ = volclean.classify(vol(bad, 1000), set(), 24, now=NOW)
            self.assertFalse(ok, bad)


if __name__ == "__main__":
    unittest.main(verbosity=2)
