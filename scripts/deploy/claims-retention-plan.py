#!/usr/bin/env python3
"""Owner-side claims object planning. No network object-storage client or mutations."""
import argparse

import json
import os
import re
import stat
import sys
import urllib.parse
import urllib.request

DB = re.compile(r"ws_[a-z0-9_]{1,128}")
ID = re.compile(r"(?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|u_[a-f0-9]{64})")
MAX = 20000


class Block(Exception):
    pass


def check(v, reason):
    if not v:
        raise Block(reason)


def private_text(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
        s = os.fstat(f.fileno())
        check(stat.S_ISREG(s.st_mode) and not s.st_mode & 0o077 and s.st_uid == os.geteuid(), "credential_permissions")
        v = f.read(8193).decode("ascii").strip()
        check(0 < len(v) <= 8192, "private_input_format")
        return v


def private_auth(path):
    v = private_text(path)
    check(re.fullmatch(r"Basic [A-Za-z0-9+/=]+", v), "credential_format")
    return v


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Reader:
    def __init__(self, url, ns, auth):
        u = urllib.parse.urlsplit(url)
        check(u.scheme == "http" and u.hostname in ("127.0.0.1", "::1") and u.path == "/sql" and
              not (u.username or u.password or u.query or u.fragment), "loopback_required")
        check(re.fullmatch(r"[a-zA-Z0-9_-]+", ns), "namespace_invalid")
        self.url, self.ns, self.auth = url, ns, auth
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def read(self, db, sql):
        q = "RETURN [session::ns(),session::db()]; " + sql
        req = urllib.request.Request(self.url, q.encode(), method="POST", headers={
            "Authorization": self.auth, "Accept": "application/json", "Content-Type": "text/plain",
            "surreal-ns": self.ns, "surreal-auth-ns": self.ns, "surreal-db": db})
        with self.http.open(req, timeout=20) as f:
            b = f.read(16_000_001)
        check(len(b) <= 16_000_000, "projection_limit")
        out = json.loads(b)
        check(isinstance(out, list) and len(out) == 2 and all(x["status"] == "OK" for x in out)
              and out[0]["result"] == [self.ns, db], "query_or_scope_failed")
        return out[1]["result"]


def proof(r, db, mode, operators):
    # db was checked against a narrow ASCII identifier; no external SQL expressions.
    name = json.dumps(db)
    phys = r.read("_system", f"RETURN (INFO FOR NS STRUCTURE).databases[WHERE name = {name}].{{id,comment}};")
    check(len(phys) == 1 and type(phys[0].get("id")) is int and isinstance(phys[0].get("comment"), str)
          and bool(phys[0]["comment"]), "physical_identity_unknown")
    ws = r.read("_system", f"""SELECT type::string(id) AS wid, slug, (IF owner_subject != NONE {{ crypto::sha256(owner_subject) }} ELSE {{ NONE }}) AS owner_digest, status, test_origin,
       test_expires_at, hosted_retention_hold,
       (IF hosted_export_handoff_ref != NONE AND string::len(string::trim(hosted_export_handoff_ref)) > 0
          {{ crypto::sha256(hosted_export_handoff_ref) }} ELSE {{ NONE }}) AS handoff_digest,
       (hosted_subscription_ended_at != NONE AND hosted_subscription_ended_at <= time::now()-30d) AS aged,
       provisioning_database_id, provisioning_database_marker
       FROM workspace WHERE db_name = {name} LIMIT 2;""")
    check(len(ws) == 1, "workspace_unknown")
    w = ws[0]
    check(w.get("provisioning_database_id") == phys[0]["id"] and w.get("provisioning_database_marker")
          == phys[0]["comment"], "incarnation_unproven")
    check(w.get("hosted_retention_hold") in (None, False), "hold")
    # Only the immutable identity is projected to the protected manifest.
    ident = [w["wid"], phys[0]["id"], phys[0]["comment"]]
    wid = f"(SELECT VALUE id FROM workspace WHERE db_name = {name} LIMIT 1)[0]"
    if mode == "hosted":
        check(w.get("status") in ("active", "archived") and w.get("aged") is True and
              w.get("test_origin") is None and w.get("test_expires_at") is None and
              isinstance(w.get("handoff_digest"), str) and re.fullmatch(r"[a-f0-9]{64}", w["handoff_digest"]), "hosted_not_eligible")
        check(r.read("_system", f"""SELECT VALUE id FROM quota_subscription_item WHERE workspace = {wid}
              AND status IN ["active","scheduled"] LIMIT 1;""") == [], "live_subscription")
        ident.append(w["handoff_digest"])
    else:
        # Fail closed on legacy unmarked or mixed-membership workspaces. Invitation provenance,
        # not email, name, expiry, or a mutable test flag alone, is the authority.
        check(w.get("status") in ("active", "archived"), "workspace_unstable")
        owner = f"({wid}).owner_subject"
        owner_digest = w.get("owner_digest")
        check(isinstance(owner_digest,str) and re.fullmatch(r"[a-f0-9]{64}",owner_digest), "synthetic_subject_unknown")
        # Include disabled human rows; absence from the control-plane membership index proves nothing.
        # A virtual row only passes as an unbound virtual identity or with the very same owner.
        check(r.read(db, f"""SELECT VALUE 1 FROM user WHERE
            (kind NOT IN ["human","virtual"] OR (kind = "human" AND subject = NONE)
            OR (subject != NONE AND crypto::sha256(subject) != "{owner_digest}")) LIMIT 1;""") == [], "local_membership_unproven")
        invited = r.read("_system", f"""SELECT type::string(id) AS invite, operator_subject, workspace_slug,
              status, (test_kit_cancellation_token != NONE) AS cancellable, (test_kit_purged_at != NONE) AS disabled_marker, (repair_workspace != NONE OR error_code IN
               ["invite-provisioning-workspace-provisioning-repair-required","invite-provisioning-workspace-provisioning-conflict"]
               OR execution != NONE OR execution_until != NONE) AS repair
              FROM ops_invitation WHERE test_kit_managed = true AND idp_user_id = {owner}
              AND string::starts_with(idempotency_key, "test-kit:") LIMIT 2;""")
        check(len(invited) == 1, "synthetic_origin_unknown")
        inv = invited[0]
        check(isinstance(inv.get("operator_subject"),str) and inv["operator_subject"] in operators and inv.get("workspace_slug") == w["slug"], "synthetic_origin_unknown")
        origin = "test-kit:" + inv["operator_subject"]
        check(w.get("test_origin") in (None, origin), "synthetic_origin_unknown")
        reg = r.read("_system", f"SELECT origin,purge_in_progress FROM test_subject WHERE subject = {owner} LIMIT 2;")
        check(len(reg) == 1 and reg[0].get("origin") == origin, "synthetic_subject_unknown")
        # Deliberately stricter than manual purge: anything except an identified owner blocks.
        check(r.read("_system", f"""SELECT VALUE id FROM user_workspace_index WHERE workspace = {wid}
               AND (subject = NONE OR subject != {owner}) LIMIT 1;""") == [], "membership_unproven")
        if mode == "test-kit-purge":
            check(inv["status"] == "completed" and inv["disabled_marker"] is True and reg[0].get("purge_in_progress") is True,
                  "manual_purge_not_confirmed")
        else:
            check(inv["status"] == "failed" and inv["cancellable"] is True and inv["repair"] is False and inv["disabled_marker"] is False,
                  "failed_invitation_unproven")
            check(r.read("_system", f"""SELECT VALUE id FROM workspace WHERE owner_subject = {owner}
                    AND db_name != {name} LIMIT 1;""") == [], "foreign_workspace")
        ident.append(inv["invite"])
    return ident


def snapshot(r, db, mode, operators):
    check(DB.fullmatch(db) and mode in ("hosted", "test-kit-purge", "failed-test-kit"), "invalid_target")
    before = proof(r, db, mode, operators)
    tables = r.read(db, "RETURN object::keys((INFO FOR DB).tables);")
    check(isinstance(tables, list) and {"claim_submission","claim_attachment","claim_upload_intent"} <= set(tables), "incomplete_schema")
    def rows(table, cols):
        data = r.read(db, f"SELECT {cols} FROM {table} LIMIT {MAX+1} TIMEOUT 10s;")
        check(isinstance(data, list) and len(data) <= MAX, "projection_limit")
        return data
    parents = set(rows("claim_submission","VALUE type::string(id)"))
    attachments = rows("claim_attachment","type::string(id) AS rid,type::string(submission_id) AS parent,storage_key,byte_size")
    intents = rows("claim_upload_intent","type::string(attachment_id) AS rid,type::string(submission_id) AS parent,storage_key,byte_size,state")
    expected = {}
    registered = {}
    modern = set()
    for a in attachments:
        key = a.get("storage_key")
        parts = key.split("/") if isinstance(key, str) else []
        parent = a.get("parent")
        check(isinstance(parent,str) and parent.startswith("claim_submission:") and parent in parents, "parent_unproven")
        check(len(parts)==5 and parts[:3]==["claims",db,parent.split(":",1)[1]] and ID.fullmatch(parts[3])
              and parts[4] not in ("",".","..") and all(ord(c)>=32 and ord(c)!=127 for c in parts[4]), "key_unproven")
        check(key not in expected and a["rid"] not in registered and type(a.get("byte_size")) is int
              and a["byte_size"]>0, "ambiguous_registration")
        if parts[3].startswith("u_"):
            check(a["rid"] == "claim_attachment:"+parts[3], "key_unproven")
            modern.add(a["rid"])
        registered[a["rid"]] = [key,parent,a["byte_size"]]
        expected[key] = [a["rid"],parent,a["byte_size"]]
    seen = set()
    for i in intents:
        check(i.get("state")=="ready", "unfinished_upload")
        rid = i.get("rid")
        check(rid in modern and rid not in seen and registered[rid] ==
              [i.get("storage_key"),i.get("parent"),i.get("byte_size")], "intent_disagrees")
        seen.add(rid)
    check(seen==modern, "intent_disagrees")
    check(before==proof(r,db,mode,operators), "scope_changed")
    return {"mode":mode,"identity":before,"objects":{k:expected[k] for k in sorted(expected)}}


def run(r, db, mode, operators=frozenset()):
    one = snapshot(r, db, mode, operators)
    check(one == snapshot(r, db, mode, operators), "snapshot_changed")
    return dict(version=1, dry_run=True, executable=False, namespace=r.ns, database=db, **one)


def emit_private(path, data):
    directory, name = os.path.split(os.path.abspath(path))
    fd = os.open("/", os.O_DIRECTORY)
    try:
        for component in directory.split("/"):
            if not component:
                continue
            child = os.open(component, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        s = os.fstat(fd)
        check(s.st_uid == os.geteuid() and not s.st_mode & 0o077, "private_directory_required")
        # Fresh name + hardlink publishes only a fully written/read-back file without overwriting.
        # An unclean stop can leave a 0600 staging file, never a partial final manifest.
        stage = ".plan-" + os.urandom(16).hex()
        out = os.open(stage, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            encoded = json.dumps(data, ensure_ascii=True, sort_keys=True).encode()
            with os.fdopen(out,"w+b") as f:
                f.write(encoded)
                f.flush()
                os.fsync(f.fileno())
                f.seek(0)
                check(f.read()==encoded, "private_readback_failed")
            os.link(stage,name,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
            os.fsync(fd)
        finally:
            os.unlink(stage, dir_fd=fd)
    finally:
        os.close(fd)



def main():
    p = argparse.ArgumentParser(description=__doc__)
    for key in ("namespace","database","mode","sql-url","viewer-auth-file","private-manifest"):
        p.add_argument("--"+key, required=True)
    p.add_argument("--allowed-test-operators-file")
    a = p.parse_args()
    try:
        r = Reader(a.sql_url,a.namespace,private_auth(a.viewer_auth_file))
        operators = (set(private_text(a.allowed_test_operators_file).splitlines())
                     if a.allowed_test_operators_file else set())
        result = run(r, a.database, a.mode, operators)
        emit_private(a.private_manifest,result)
        print(json.dumps({"dry_run":True,"status":"planned","object_count":len(result["objects"]),"deleted":0}))
    except Exception as ex:
        print(json.dumps({"dry_run":True,"status":"blocked","reason":str(ex) if isinstance(ex,Block) else "source_or_io_unknown","deleted":0}))
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
