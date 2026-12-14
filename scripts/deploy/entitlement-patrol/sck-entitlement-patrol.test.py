import contextlib
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import unittest
from http.client import HTTPConnection
import base64

import importlib.util

spec = importlib.util.spec_from_file_location("patrol", Path(__file__).with_name("sck-entitlement-patrol.py"))
patrol = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patrol)
NOW = datetime(2026, 12, 14, 10, 16, tzinfo=timezone.utc)


def fixture():
    workspaces = [dict(db_name=f"ws_{i:02}", status="active", revision=2, digest="current",
                       resolver_version="v1", collections=["open"], entitlement_expired=False)
                  for i in range(56)]
    projections = [dict(workspace_id=w["db_name"], status="active", revision="2:g",
                        revision_number=2, digest="obsolete" if i < 7 else "current",
                        resolver_version="v1", confirmation_elapsed=i >= 7, confirmation_invalid=False)
                   for i, w in enumerate(workspaces[:13])]
    projections += [dict(projections[0], workspace_id=f"ws_orphan_{i:02}") for i in range(16)]
    gates = [
        dict(id=f"gate:{p['workspace_id']}", workspace_id=p["workspace_id"], revision="2:g", license_expired=False)
        for p in projections
    ]
    gates += [dict(id=f"gate:old_{i}", workspace_id="ws_07", revision="1", license_expired=False) for i in range(10)]
    gates += [dict(id=f"gate:obsolete_{i}", workspace_id="ws_00", revision="2:g", license_expired=False) for i in range(32)]
    gates += [dict(id=f"gate:valid_{i}", workspace_id="ws_08", revision="2:g", license_expired=False) for i in range(8)]
    return dict(workspaces=workspaces, projections=projections, gates=gates, quota=[], audit={})


def summary(result):
    return {a["key"]: a["detail"]["count"] for a in patrol.alerts(result, NOW)}


class PatrolTest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("SURREAL_FORK_BINARY"), "requires local SurrealDB fork")
    def test_read_only_queries_with_namespace_viewer(self):
        binary = os.environ["SURREAL_FORK_BINARY"]
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        root_password, viewer_password = secrets.token_hex(24), secrets.token_hex(24)

        def sql(statement, user="fixture", password=root_password, namespace=None, database=None):
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            headers = {"Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode(),
                       "Accept": "application/json", "Content-Type": "text/plain"}
            if namespace:
                headers.update({"surreal-ns": namespace, "surreal-auth-ns": namespace, "surreal-db": database})
            try:
                conn.request("POST", "/sql", statement, headers)
                reply = conn.getresponse()
                return reply.status, json.loads(reply.read())
            finally:
                conn.close()

        with tempfile.TemporaryDirectory() as path, subprocess.Popen(
            [binary, "start", "--bind", f"127.0.0.1:{port}", f"rocksdb:{Path(path) / 'data'}"],
            cwd=path,
            env={**os.environ, "SURREAL_USER": "fixture", "SURREAL_PASS": root_password},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as process:
            try:
                for _ in range(100):
                    try:
                        sql("RETURN true;")
                        break
                    except OSError:
                        time.sleep(0.1)
                else:
                    self.fail("local fork did not start")
                status, seeded = sql(f"""
                    DEFINE NAMESPACE IF NOT EXISTS main; USE NS main;
                    DEFINE USER audit ON NAMESPACE PASSWORD "{viewer_password}" ROLES VIEWER;
                    DEFINE DATABASE _system; DEFINE DATABASE platform_content; USE DB _system;
                    DEFINE TABLE workspace PERMISSIONS NONE;
                    DEFINE TABLE workspace_product_entitlement PERMISSIONS NONE;
                    DEFINE TABLE product_entitlement_audit PERMISSIONS NONE;
                    CREATE workspace:sample SET slug="devin-meeting-ws", db_name="ws_fixture",
                      status="active", current_product_entitlement=workspace_product_entitlement:cur,
                      desired_quota_projection={{created_at:time::now()-16m,revision:2,canonical_digest:"new"}},
                      applied_quota_projection={{revision:2,canonical_digest:"old"}};
                    CREATE workspace:fresh SET db_name="ws_fresh", status="active",
                      desired_quota_projection={{created_at:time::now()-14m,revision:2,canonical_digest:"new"}};
                    CREATE workspace_product_entitlement:cur SET workspace=workspace:sample, revision=2,
                      digest="current", resolver_version="v1", content_collections=["open"];
                    USE DB platform_content;
                    DEFINE TABLE content_authorization_projection PERMISSIONS NONE;
                    DEFINE TABLE content_read_gate PERMISSIONS NONE;
                    CREATE content_authorization_projection:p SET workspace_id="ws_fixture", status="active",
                      revision="2:g", revision_number=2, digest="current", resolver_version="v1",
                      confirmed_at=time::now()-17m, confirmed_until=time::now()-2m;
                    CREATE content_read_gate:g SET workspace_id="ws_fixture", status="active", revision="2:g";
                    CREATE content_read_gate:expired SET workspace_id="ws_fixture", status="active", revision="2:g",
                      license_until=time::now()-1m;
                """)
                self.assertEqual(status, 200)
                self.assertEqual([row["result"] for row in seeded if row["status"] != "OK"], [])
                snapshot = patrol.read_snapshot("audit", viewer_password, port=port)
                counts = {kind: len(rows) for kind, rows in patrol.findings(snapshot).items()}
                self.assertEqual(counts, {"stale-content": 0, "expired-gate": 1, "quota-unconverged": 1})
                self.assertEqual(snapshot["audit"], {"current_revision": 2, "unlinked_revisions": [2]})
                sql("UPDATE content_read_gate:g SET status='closed';", "audit", viewer_password,
                    "main", "platform_content")
                _, stored = sql("USE NS main DB platform_content; SELECT VALUE status FROM content_read_gate:g;")
                self.assertEqual(stored[-1]["result"], ["active"])
                print("真库：namespace VIEWER 读到 PERMISSIONS NONE 的巡检字段，UPDATE 未改行")
            finally:
                process.terminate()
                process.wait(timeout=5)

    def test_production_shape_and_convergence(self):
        data = fixture()
        self.assertEqual(tuple(len(data[k]) for k in ("workspaces", "projections", "gates")), (56, 29, 79))
        result = patrol.findings(data)
        stale = result["stale-content"]
        self.assertEqual(sum(kind == "projection" for kind, _ in stale), 23)
        self.assertEqual(sum(kind == "gate" for kind, _ in stale), 65)
        self.assertNotIn(("projection", "ws_07"), stale)
        self.assertIn(("gate", "gate:old_0"), stale)
        self.assertNotIn(("gate", "gate:ws_08"), stale)
        self.assertEqual(summary(result), {"entitlement-patrol:stale-content:2026-12-14": 88})
        print("生产形态回放：56 workspace / 29 projection / 79 active gate；23 stale projection / 65 stale gate;",
              json.dumps(summary(result)))
        for p in data["projections"]:
            if ("projection", p["workspace_id"]) in stale:
                p["status"] = "closed"
        data["gates"] = [g for g in data["gates"] if ("gate", g["id"]) not in stale]
        self.assertEqual(summary(patrol.findings(data)), {})
        print("收敛后回放：", json.dumps(summary(patrol.findings(data))))

    def test_expired_license_invalid_window_and_quota(self):
        data = fixture()
        data["projections"][9]["confirmation_invalid"] = True
        data["gates"][10]["license_expired"] = True
        data["quota"] = [{"db_name": "ws_55"}]
        result = patrol.findings(data)
        self.assertEqual(result["expired-gate"], {("gate", "gate:ws_09"), ("gate", "gate:ws_10")})
        self.assertEqual(result["quota-unconverged"], {("workspace", "ws_55")})
        print("过期许可/坏窗口和配额注入回放：", json.dumps(summary(result)))

    def test_confirmation_and_audit(self):
        first, second = fixture(), fixture()
        second["gates"] = second["gates"][1:]
        result, _ = patrol.confirmed_findings(iter((first, second)).__next__)
        self.assertNotIn(("gate", "gate:ws_00"), result["stale-content"])
        self.assertEqual(patrol.audit_summary(
            [{"snapshot": "e:2"}], [{"id": "e:1", "revision": 1}, {"id": "e:2", "revision": 2}],
            [{"entitlement": "e:1"}],
        ), {"current_revision": 2, "unlinked_revisions": [2]})

    def test_success_only_receipts_retry_and_next_day(self):
        data = fixture()
        data["quota"] = [{"db_name": "ws_55"}]
        result = patrol.findings(data)
        planned = list(patrol.alerts(result, NOW))
        sent = []

        def fail_one(a):
            if "stale-content" in a["key"]:
                raise RuntimeError("offline")
            sent.append(a["key"])

        with tempfile.TemporaryDirectory() as path:
            state = Path(path)
            with self.assertRaises(RuntimeError), contextlib.redirect_stderr(io.StringIO()):
                patrol.deliver(state, planned, fail_one)
            patrol.deliver(state, planned, lambda a: sent.append(a["key"]))
            patrol.deliver(state, planned, lambda a: self.fail(a["key"]))
            patrol.deliver(state, list(patrol.alerts(result, NOW.replace(day=15))), lambda a: sent.append(a["key"]))
        self.assertEqual(sent, [
            "entitlement-patrol:quota-unconverged:2026-12-14",
            "entitlement-patrol:stale-content:2026-12-14",
            "entitlement-patrol:stale-content:2026-12-15",
            "entitlement-patrol:quota-unconverged:2026-12-15",
        ])


if __name__ == "__main__":
    unittest.main()
