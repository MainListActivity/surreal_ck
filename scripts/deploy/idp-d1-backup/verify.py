#!/usr/bin/env python3
"""Verify a local restored SQLite against the first line of an authenticated SQL snapshot.
No execution of dump SQL. Pass decrypted SQL via stdin and use only an isolated clone.
"""
import hashlib
import json
import pathlib
import sqlite3
import sys


def verify(db, header):
    prefix = b"-- D1-MANIFEST "
    if not header.startswith(prefix) or len(header) > 1024 * 1024:
        raise ValueError
    meta = json.loads(header[len(prefix):])
    if meta["version"] != 1 or not isinstance(meta["counts"], dict):
        raise ValueError
    db.execute("PRAGMA query_only=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("BEGIN")
    schema = sorted(tuple(r) for r in db.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema "
        "WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'"))
    digest = hashlib.sha256(json.dumps(schema, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    if not schema or digest != meta["schema_sha256"]:
        raise ValueError
    counts = {}
    for kind, name, _, _ in schema:
        if kind == "table":
            ident = '"' + name.replace('"', '""') + '"'
            counts[name] = db.execute("SELECT count(*) FROM " + ident).fetchone()[0]
    if not counts or counts != meta["counts"] or any(type(n) is not int for n in meta["counts"].values()):
        raise ValueError
    seq = {}
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone():
        for name, number in db.execute("SELECT name,seq FROM sqlite_sequence"):
            if name in counts:
                if name in seq or type(number) is not int:
                    raise ValueError
                seq[name] = number
    if seq != meta["sequence"] or any(type(n) is not int for n in meta["sequence"].values()):
        raise ValueError
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError
    if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise ValueError
    return {"ok": True, "tables": len(counts), "rows": sum(counts.values()),
            "sequence": "match", "schema": "match", "counts": "match", "integrity": "ok", "fk": 0}


if __name__ == "__main__":
    try:
        path = pathlib.Path(sys.argv[1]).resolve(strict=True)
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            result = verify(db, sys.stdin.buffer.readline(1024 * 1024 + 1))
        finally:
            db.close()
        print(json.dumps(result))
    except Exception:
        print('{"ok":false,"reason":"restore_check_failed"}', file=sys.stderr)
        sys.exit(1)
