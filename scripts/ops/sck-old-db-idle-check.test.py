"""sck-old-db-idle-check.py 的判据测试：用虚拟时钟和假指标跑真实脚本，不联网、不等待。"""
import contextlib
import io
import json
import os
import runpy
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

TOOL = Path(__file__).with_name("sck-old-db-idle-check.py")
FAST = ("heartbeat", "event_processing", "graph_fold", "diskann_writer_leases")


class Host:
    """t 秒时的指标。passes/backlog/items/failed 是给单个任务改写的函数。"""

    def __init__(self, compaction=lambda t: (5 + int((t + 275) // 300), 0), draining=True, websockets=0, active=1, **jobs):
        self.now, self.compaction, self.jobs, self.active = 0.0, compaction, jobs, active
        self.drain = {"draining": draining, "websockets": websockets, "pending_live": 0}

    def metrics(self):
        turns = int(self.now / 5) + 1
        rows = {job: (turns, 0, 0, 0) for job in (*FAST, "event_adoption", "live_query_gc")}
        rows["table_migration"] = (turns * 7, turns * 6, 0, 0)  # 库多时的常态：每圈 7 页，6 次「仍有剩余」
        done, more = self.compaction(self.now)
        rows["index_compaction"] = (done, more, 0, 0)
        for job, change in self.jobs.items():
            rows[job] = change(turns)
        out = [f"surrealdb_http_active_requests {self.active}"]
        for job, (done, more, items, failed) in rows.items():
            out.append(f'surrealdb_task_pass_total{{job="{job}",outcome="success",lease="held"}} {done}')
            if failed:
                out.append(f'surrealdb_task_pass_total{{job="{job}",outcome="error",lease="held"}} {failed}')
            if more:
                out.append(f'surrealdb_task_backlog_total{{job="{job}"}} {more}')
            if items:
                out.append(f'surrealdb_task_items_total{{job="{job}"}} {items}')
            out.append(f'surrealdb_task_pass_duration_seconds_sum{{job="{job}"}} 0.01')
        return "\n".join(out)

    def open(self, request, timeout):
        body = json.dumps(self.drain) if request.full_url.endswith("/drain") else self.metrics()
        return contextlib.closing(io.BytesIO(body.encode()))

    def sleep(self, seconds):
        self.now += seconds


class IdleCheckTest(unittest.TestCase):
    def check(self, host, rounds="6", **env):
        with tempfile.NamedTemporaryFile("w") as netrc:
            netrc.write("machine 127.0.0.1 login probe password placeholder\n")
            netrc.flush()
            out = io.StringIO()
            with mock.patch.object(time, "sleep", host.sleep), mock.patch.object(time, "monotonic", lambda: host.now), \
                    mock.patch.object(urllib.request, "urlopen", host.open), mock.patch.object(sys, "argv", ["tool", "1", rounds]), \
                    mock.patch.dict(os.environ, {"NETRC": netrc.name, **env}), contextlib.redirect_stdout(out), \
                    self.assertRaises(SystemExit) as stop:
                runpy.run_path(str(TOOL), run_name="__main__")
        self.assertNotIn("placeholder", out.getvalue())
        return stop.exception.code, out.getvalue()

    def test_pages_left_over_are_normal_and_a_fresh_compaction_opens_the_window(self):
        code, out = self.check(Host())
        self.assertEqual(code, 0, out)
        self.assertIn("在等索引压缩做完下一次", out)
        self.assertIn("请在 260 秒内停", out)

    def test_waits_for_the_next_compaction_instead_of_reporting_a_stuck_lane(self):
        code, out = self.check(Host(compaction=lambda t: (5, 0)), rounds="10")
        self.assertEqual(code, 1, out)
        self.assertNotIn("说明有一轮还在跑", out)

    def test_compaction_overdue_means_one_is_running(self):
        code, out = self.check(Host(compaction=lambda t: (5, 0)), rounds="20")
        self.assertEqual(code, 1)
        self.assertIn("说明有一轮还在跑", out)

    def test_a_compaction_that_keeps_leaving_work_is_busy(self):
        code, out = self.check(Host(compaction=lambda t: (5 + int(t / 5), 5 + int(t / 5))))
        self.assertEqual(code, 1)
        self.assertIn("index_compaction 翻了", out)

    def test_a_compaction_spanning_rounds_does_not_open_the_window(self):
        # 第一轮只有没做完的页，第二轮才做完：不知道何时开始，不能据此推算下一次。
        code, out = self.check(Host(compaction=lambda t: (5 + (t >= 20) + (t >= 40), int(t >= 20))))
        self.assertEqual(code, 1, out)

    def test_busy_reasons(self):
        cases = {
            "没翻完一整圈": ("table_migration", lambda n: (n * 7, n * 7, 0, 0), "还没翻完一整圈"),
            "真在迁移": ("table_migration", lambda n: (n * 7, 0, n, 0), "有实际工作"),
            "失败": ("live_query_gc", lambda n: (n, 0, 0, n), "live_query_gc 失败"),
            "执行线卡住": ("event_adoption", lambda n: (1, 0, 0, 0), "没有完成任何一次"),
            "异步事件": ("event_processing", lambda n: (n, 0, n, 0), "仍有异步事件"),
        }
        for name, (job, change, reason) in cases.items():
            with self.subTest(name):
                code, out = self.check(Host(**{job: change}))
                self.assertEqual(code, 1, out)
                self.assertIn(reason, out)

    def test_open_requests_and_connections_are_busy(self):
        self.assertEqual(self.check(Host(active=2))[0], 1)
        self.assertEqual(self.check(Host(websockets=1))[0], 1)

    def test_not_draining_or_restarted_is_unknown(self):
        self.assertEqual(self.check(Host(draining=False))[0], 2)
        self.assertEqual(self.check(Host(heartbeat=lambda n: (100 - n, 0, 0, 0)))[0], 2)

    def test_a_shorter_interval_is_configurable(self):
        code, out = self.check(Host(compaction=lambda t: (int(t / 5), 0)), COMPACTION_INTERVAL="5")
        self.assertEqual(code, 0, out)


if __name__ == "__main__":
    unittest.main()
