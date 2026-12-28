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
SCHEMA = Path(__file__).resolve().parents[3] / "shared" / "sql"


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
    def test_read_only_queries_with_database_viewers(self):
        binary = os.environ["SURREAL_FORK_BINARY"]
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        root_password = secrets.token_hex(24)
        env = {"SYSTEM_USER": "patrol_system", "SYSTEM_PASS": secrets.token_hex(24),
               "CONTENT_USER": "patrol_content", "CONTENT_PASS": secrets.token_hex(24)}

        def sql(statement, *, prefix=None, auth_db=None, query_db=None, timeout=3):
            conn = HTTPConnection("127.0.0.1", port, timeout=timeout)
            headers = {"Authorization": "Basic " + base64.b64encode(f"fixture:{root_password}".encode()).decode(),
                       "Accept": "application/json", "Content-Type": "text/plain"}
            if prefix:
                identity = f"{env[f'{prefix}_USER']}:{env[f'{prefix}_PASS']}"
                headers.update({"Authorization": "Basic " + base64.b64encode(identity.encode()).decode(),
                                "surreal-auth-ns": "main", "surreal-auth-db": auth_db,
                                "surreal-ns": "main", "surreal-db": query_db or auth_db})
            try:
                conn.request("POST", "/sql", statement.encode(), headers)
                reply = conn.getresponse()
                return reply.status, json.loads(reply.read()) if reply.status == 200 else []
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
                def checked(statement):
                    # Local RocksDB schema setup can stall on a loaded hosted runner.
                    status, rows = sql(statement, timeout=20)
                    self.assertEqual(status, 200)
                    self.assertEqual([row["result"] for row in rows if row["status"] != "OK"], [])
                    return rows[-1]["result"]

                checked("""
                    DEFINE NAMESPACE IF NOT EXISTS main; USE NS main;
                    DEFINE DATABASE _system; DEFINE DATABASE platform_content;
                """)
                for database, directory, files in (
                    ("_system", "system", ("001-init", "005-quota-entitlement-reconciliation",
                                           "021-product-entitlement")),
                    ("platform_content", "platform-content", ("001-content-schema", "006-content-reader",
                                                               "011-content-read-gate-permissions")),
                ):
                    for name in files:
                        checked(f"USE NS main DB {database};" + (SCHEMA / directory / f"{name}.surql").read_text())

                checked(f"""
                    USE NS main DB _system;
                    DEFINE USER {env["SYSTEM_USER"]} ON DATABASE PASSWORD "{env["SYSTEM_PASS"]}" ROLES VIEWER;
                    CREATE workspace:sample SET slug="devin-meeting-ws", db_name="ws_fixture",
                      name="Fixture", owner_subject="fixture",
                      status="active", current_product_entitlement=workspace_product_entitlement:cur,
                      desired_quota_projection=quota_policy_projection:desired,
                      applied_quota_projection=quota_policy_projection:applied;
                    CREATE workspace:fresh SET slug="fresh", db_name="ws_fresh", status="active",
                      name="Fresh", owner_subject="fixture", desired_quota_projection=quota_policy_projection:fresh;
                    LET $quota = {{entitlement:resource_entitlement:fixture, compiler_version:"v1",
                      native_capability:"fixture", native_contract_major:1, info_format_version:1,
                      rules:[], correlation_id:"fixture"}};
                    CREATE quota_policy_projection:desired CONTENT object::extend($quota, {{
                      workspace:workspace:sample, revision:2, canonical_digest:"new", created_at:time::now()-16m}});
                    CREATE quota_policy_projection:applied CONTENT object::extend($quota, {{
                      workspace:workspace:sample, revision:1, canonical_digest:"old", created_at:time::now()-17m}});
                    CREATE quota_policy_projection:fresh CONTENT object::extend($quota, {{
                      workspace:workspace:fresh, revision:2, canonical_digest:"new", created_at:time::now()-14m}});
                    LET $entitlement = {{workspace:workspace:sample, summary:"fixture", resolver_version:"v1",
                      base_source_kind:"none", effective_until:time::now()+1h,
                      content_collections:[{{collection_key:"open",display_name:"Open"}}],
                      content_actions:[], content_sources:[], ai_actions:[], features:[], correlation_id:"fixture"}};
                    CREATE workspace_product_entitlement:cur CONTENT
                      object::extend($entitlement, {{revision:2,digest:"sha256:current"}});
                    CREATE workspace_product_entitlement:prev CONTENT
                      object::extend($entitlement, {{revision:1,digest:"sha256:previous"}});
                    CREATE product_entitlement_audit:prev SET workspace=workspace:sample,
                      entitlement=workspace_product_entitlement:prev, action="grant", actor_subject="fixture",
                      reason="fixture", idempotency_key="fixture", request_digest="fixture";
                    USE DB platform_content;
                    DEFINE USER {env["CONTENT_USER"]} ON DATABASE PASSWORD "{env["CONTENT_PASS"]}" ROLES VIEWER;
                    CREATE content_authorization_projection:p SET workspace_id="ws_fixture", status="active",
                      revision="2:g", revision_number=2, digest="sha256:current", resolver_version="v1",
                      collections=["open"], content_actions=[], ai_actions=[], allowed_subjects=[],
                      confirmed_at=time::now()-17m, confirmed_until=time::now()-2m;
                    LET $gate = {{workspace_id:"ws_fixture",status:"active",revision:"2:g",
                      version:content_version:fixture,item:content_item:fixture,license:source_license_revision:fixture,
                      actions:[],ai_actions:[],source_status:"active",publication_status:"published",
                      license_from:time::now()-1h,license_actions:[],collection_matched:true,allowed_subjects:[]}};
                    CREATE content_read_gate:g CONTENT $gate;
                    CREATE content_read_gate:expired CONTENT object::extend($gate, {{
                      version:content_version:expired, license_until:time::now()-1m}});
                """)
                snapshot = patrol.read_snapshot(env, port=port)
                self.assertEqual(next(w for w in snapshot["workspaces"] if w["db_name"] == "ws_fixture"),
                                 {"db_name": "ws_fixture", "status": "active", "revision": 2,
                                  "digest": "sha256:current", "resolver_version": "v1",
                                  "collections": [{"collection_key": "open", "display_name": "Open"}],
                                  "entitlement_expired": False})
                self.assertEqual(snapshot["projections"], [
                    {"workspace_id": "ws_fixture", "status": "active", "revision": "2:g", "revision_number": 2,
                     "digest": "sha256:current", "resolver_version": "v1",
                     "confirmation_elapsed": True, "confirmation_invalid": False}])
                self.assertEqual(patrol.findings(snapshot), {
                    "stale-content": set(), "expired-gate": {("gate", "content_read_gate:expired")},
                    "quota-unconverged": {("workspace", "ws_fixture")}})
                self.assertEqual(snapshot["audit"], {"current_revision": 2, "unlinked_revisions": [2]})
                self.assertEqual(checked("USE NS main; LET $info = (INFO FOR NS); RETURN object::keys($info.users);"), [])
                for prefix, db, own_record, other_db, other_record in (
                    ("SYSTEM", "_system", "workspace:sample", "platform_content", "content_read_gate:g"),
                    ("CONTENT", "platform_content", "content_read_gate:g", "_system", "workspace:sample"),
                ):
                    user = env[f"{prefix}_USER"]
                    self.assertEqual(checked(f"USE NS main DB {db}; LET $info = (INFO FOR DB STRUCTURE); "
                                             f'RETURN $info.users[WHERE name = "{user}"].{{name, roles}};'),
                                     [{"name": user, "roles": ["VIEWER"]}])
                    new_status = "archived" if prefix == "SYSTEM" else "closed"
                    sql(f"UPDATE {own_record} SET status='{new_status}';", prefix=prefix, auth_db=db)
                    self.assertEqual(checked(f"USE NS main DB {db}; SELECT VALUE status FROM {own_record};"),
                                     ["active"])
                    status, rows = sql(f"SELECT VALUE status FROM {other_record};",
                                       prefix=prefix, auth_db=db, query_db=other_db)
                    self.assertTrue(status != 200 or rows[0]["status"] != "OK" or rows[0]["result"] == [])
                print("真库：两个 DB VIEWER 读到六张表的巡检字段，不能跨库读取，UPDATE 未改行；无 NS 用户")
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
