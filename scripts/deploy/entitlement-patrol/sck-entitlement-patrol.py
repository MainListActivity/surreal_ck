#!/usr/bin/env python3
"""只读巡检跨库内容授权和原生配额；仅向公司 ops_alert 投递。"""
import argparse
import base64
from datetime import datetime, timezone
import fcntl
from http.client import HTTPConnection
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import json
from pathlib import Path
import sys


SYSTEM = """
SELECT db_name, status, current_product_entitlement.revision AS revision,
  current_product_entitlement.digest AS digest,
  current_product_entitlement.resolver_version AS resolver_version,
  current_product_entitlement.content_collections AS collections,
  (current_product_entitlement.effective_until != NONE
    AND current_product_entitlement.effective_until <= time::now()) AS entitlement_expired
FROM workspace;
SELECT db_name FROM workspace WHERE status = "active"
  AND desired_quota_projection != NONE
  AND desired_quota_projection.created_at <= time::now() - 15m
  AND (applied_quota_projection = NONE OR applied_quota_projection.revision = NONE
    OR desired_quota_projection.revision != applied_quota_projection.revision
    OR desired_quota_projection.canonical_digest != applied_quota_projection.canonical_digest);
"""
CONTENT = """
SELECT workspace_id, status, revision, revision_number, digest, resolver_version,
  (confirmed_until <= time::now()) AS confirmation_elapsed,
  (confirmed_at > time::now() OR confirmed_until <= confirmed_at
    OR confirmed_until > confirmed_at + 15m) AS confirmation_invalid
FROM content_authorization_projection;
SELECT id, workspace_id, revision,
  (license_until != NONE AND license_until <= time::now()) AS license_expired
FROM content_read_gate WHERE status = "active";
"""
AUDIT = """
SELECT current_product_entitlement AS snapshot FROM workspace WHERE slug = "devin-meeting-ws";
SELECT id, revision FROM workspace_product_entitlement
  WHERE workspace IN (SELECT VALUE id FROM workspace WHERE slug = "devin-meeting-ws");
SELECT entitlement FROM product_entitlement_audit
  WHERE workspace IN (SELECT VALUE id FROM workspace WHERE slug = "devin-meeting-ws");
"""
TITLES = {
    "stale-content": "跨库内容授权陈旧",
    "expired-gate": "内容门禁许可过期或确认窗口无效",
    "quota-unconverged": "工作区原生配额未收敛",
}
MAX_RESPONSE = 16_000_000


def database_auth(env, prefix):
    user, password = env[f"{prefix}_USER"], env[f"{prefix}_PASS"]
    if not user or not password or ":" in user:
        raise ValueError()
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def read_snapshot(env, *, port=8000):
    system_auth = database_auth(env, "SYSTEM")
    content_auth = database_auth(env, "CONTENT")

    def read(db, auth, sql, count):
        with_connection = HTTPConnection("127.0.0.1", port, timeout=15)
        try:
            with_connection.request("POST", "/sql", "RETURN [session::ns(), session::db()];" + sql, {
                "Authorization": auth, "Accept": "application/json",
                "Content-Type": "text/plain", "surreal-auth-ns": "main",
                "surreal-auth-db": db, "surreal-ns": "main", "surreal-db": db,
            })
            response = with_connection.getresponse()
            if response.status != 200:
                raise RuntimeError("patrol_http_failed")
            body = response.read(MAX_RESPONSE + 1)
        finally:
            with_connection.close()
        if len(body) > MAX_RESPONSE:
            raise RuntimeError("patrol_response_limit")
        results = json.loads(body)
        if (not isinstance(results, list) or len(results) != count + 1
                or any(r.get("status") != "OK" for r in results)
                or results[0].get("result") != ["main", db]
                or any(not isinstance(r.get("result"), list) for r in results[1:])):
            raise RuntimeError("patrol_query_or_scope_failed")
        return [r["result"] for r in results[1:]]

    workspaces, quota = read("_system", system_auth, SYSTEM, 2)
    projections, gates = read("platform_content", content_auth, CONTENT, 2)
    target, snapshots, audit = read("_system", system_auth, AUDIT, 3)
    return {
        "workspaces": workspaces, "quota": quota, "projections": projections, "gates": gates,
        "audit": audit_summary(target, snapshots, audit),
    }


def audit_summary(target, snapshots, audit):
    if not target:
        return {"target": "missing"}
    ref = target[0].get("snapshot")
    audited = {row.get("entitlement") for row in audit}
    return {
        "current_revision": next((row["revision"] for row in snapshots if row["id"] == ref), None),
        "unlinked_revisions": sorted(row["revision"] for row in snapshots if row["id"] not in audited),
    }


def findings(snapshot):
    workspaces = {row["db_name"]: row for row in snapshot["workspaces"]}
    projections = {row["workspace_id"]: row for row in snapshot["projections"]}
    result = {kind: set() for kind in TITLES}

    def stale(projection):
        w = workspaces.get(projection["workspace_id"])
        return (not w or w["status"] != "active" or not w.get("collections")
                or w.get("entitlement_expired") is True or w.get("revision") is None
                or not w.get("digest") or not w.get("resolver_version")
                or w["revision"] != projection["revision_number"] or w["digest"] != projection["digest"]
                or w["resolver_version"] != projection["resolver_version"])

    for workspace, projection in projections.items():
        if projection["status"] == "active" and stale(projection):
            result["stale-content"].add(("projection", workspace))
    for gate in snapshot["gates"]:
        workspace = gate["workspace_id"]
        parent = projections.get(workspace)
        record = ("gate", gate["id"])
        if not parent or parent["status"] != "active" or parent["revision"] != gate["revision"] or stale(parent):
            result["stale-content"].add(record)
        if gate["license_expired"] or (parent and parent["status"] == "active"
                and parent["revision"] == gate["revision"] and parent["confirmation_invalid"]):
            result["expired-gate"].add(record)
    for row in snapshot["quota"]:
        result["quota-unconverged"].add(("workspace", row["db_name"]))
    return result


def confirmed_findings(read):
    first = read()
    candidates = findings(first)
    if not any(candidates.values()):
        return candidates, first["audit"]
    second = read()
    return {k: rows & candidates[k] for k, rows in findings(second).items()}, second["audit"]


def alerts(result, now):
    for kind, rows in result.items():
        if rows:
            yield {
                "source": "surreal-ck-host",
                "key": f"entitlement-patrol:{kind}:{now.date().isoformat()}",
                "severity": "warning",
                "title": f"{TITLES[kind]}：{len(rows)} 条（详见主机巡检日志）",
                "detail": {"count": len(rows), "environment": "production"},
                "occurred_at": now.isoformat().replace("+00:00", "Z"),
            }


def deliver(state, planned, send):
    state.mkdir(exist_ok=True, parents=True)
    failed = False
    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for alert in planned:
            receipt = state / (alert["key"] + ".receipt")
            if not receipt.exists():
                try:
                    send(alert)
                    receipt.touch()
                except (OSError, RuntimeError, ValueError):
                    print(f"entitlement-patrol delivery failed: {alert['key']}", file=sys.stderr)
                    failed = True
    if failed:
        raise RuntimeError("patrol_delivery_failed")


def load_ops_alert(path):
    loader = SourceFileLoader("sck_ops_alert", path)
    module = module_from_spec(spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db-env", required=True)
    parser.add_argument("--ops-env", required=True)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--ops-alert-bin", default="/usr/local/sbin/sck-ops-alert")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    stage = "config"
    try:
        ops = load_ops_alert(args.ops_alert_bin)
        env = ops.read_env(args.db_env)
        config = None if args.dry_run else ops.company_config(ops.read_env(args.ops_env))
        if not args.dry_run and not config:
            raise ValueError()
        stage = "read"
        result, audit = confirmed_findings(lambda: read_snapshot(env))
        now = datetime.now(timezone.utc)
        planned = list(alerts(result, now))
        print(json.dumps({"audit": audit, "findings": {k: sorted(v) for k, v in result.items()},
                          "alert_keys": [a["key"] for a in planned]}, ensure_ascii=False), flush=True)
        if not args.dry_run:
            stage = "company_alert"
            deliver(args.state_dir, planned, lambda a: ops.send_company(config, a))
    except (OSError, RuntimeError, ValueError, KeyError, AttributeError) as error:
        print(f"entitlement-patrol {stage} failed: {type(error).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
