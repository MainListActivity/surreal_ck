"""Durable single-host meeting-defer ledger, not an enabled release entrypoint.

The deployment adapter holds the existing release lock while it independently
verifies Evidence (including the current main and artifact), samples LiveKit
and uses this ledger. It must never derive those facts from a PR or a queue row.
A claimed row is terminal for dispatch even after a crash or unknown result.
"""

from dataclasses import asdict
from pathlib import Path
import json
import os
import sqlite3
import stat

from meeting_defer import Candidate, Row, Slot, claim, defer, finish


def serialize(row: Row) -> str:
    return json.dumps(asdict(row), sort_keys=True, separators=(",", ":"))


def deserialize(value: str) -> Row:
    data = json.loads(value)
    candidate = Candidate(**data["candidate"])
    slot = Slot(**data["slot"])
    if not candidate.valid() or not slot.valid() or data["phase"] not in {
        "pending", "claimed", "stopped", "done",
    }:
        raise ValueError("invalid deferred release record")
    return Row(candidate, slot, data["phase"], data["reason"])


class Ledger:
    def __init__(self, path: Path, *, initialize: bool = False):
        path = Path(path)
        parent = path.parent
        meta = parent.lstat()
        if (parent.resolve() != parent.absolute() or not stat.S_ISDIR(meta.st_mode)
                or meta.st_uid != os.geteuid() or meta.st_mode & 0o077):
            raise PermissionError("deferred release ledger requires a private owner directory")
        flags = os.O_NOFOLLOW | os.O_RDWR
        if initialize:
            flags |= os.O_CREAT | os.O_EXCL
        fd = os.open(path, flags, 0o600)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or info.st_uid != os.geteuid() or info.st_mode & 0o077):
                raise PermissionError("invalid deferred release ledger mode")
        finally:
            os.close(fd)
        # mode=rw does not recreate missing state. A lost ledger stops automatic release.
        with sqlite3.connect(path.absolute().as_uri() + "?mode=rw", uri=True,
                             timeout=4, isolation_level=None) as database:
            database.execute("PRAGMA synchronous=FULL")
            if initialize:
                database.execute("CREATE TABLE deferred_release (key TEXT PRIMARY KEY, state TEXT NOT NULL)")
                dirfd = os.open(parent, os.O_DIRECTORY)
                try:
                    os.fsync(dirfd)
                finally:
                    os.close(dirfd)
            else:
                database.execute("SELECT key FROM deferred_release LIMIT 0")
        self.uri = path.absolute().as_uri() + "?mode=rw"

    def transact(self, operation):
        database = sqlite3.connect(self.uri, uri=True, timeout=4, isolation_level=None)
        try:
            database.execute("PRAGMA synchronous=FULL")
            database.execute("BEGIN IMMEDIATE")
            value = operation(database)
            database.execute("COMMIT")
            return value
        finally:
            database.close()

    def enqueue(self, candidate, slot, facts, **policy):
        row = defer(candidate, slot, facts, **policy)
        if row is None:
            return False
        return self.transact(lambda db: db.execute(
            "INSERT OR IGNORE INTO deferred_release VALUES (?, ?)", (row.candidate.key, serialize(row)),
        ).rowcount == 1)

    def advance(self, candidate: Candidate, transition):
        if not candidate.valid():
            return None

        def write(db):
            result = db.execute(
                "SELECT state FROM deferred_release WHERE key = ?", (candidate.key,),
            ).fetchone()
            if result is None:
                return None
            before = deserialize(result[0])
            if before.candidate != candidate:
                return None
            after = transition(before)
            if after == before:
                return None
            changed = db.execute(
                "UPDATE deferred_release SET state = ? WHERE key = ? AND state = ?",
                (serialize(after), candidate.key, result[0]),
            ).rowcount
            return after if changed == 1 else None
        return self.transact(write)

    def claim_once(self, candidate, facts, **policy):
        after = self.advance(candidate, lambda row: claim(row, facts, **policy))
        return after is not None and after.phase == "claimed"

    def record_result(self, candidate, *, verified_deployed):
        return self.advance(candidate, lambda row: finish(row, verified_deployed=verified_deployed))


def dispatch_once(ledger, candidate, facts, invoke, **policy):
    """Only a persisted claimant calls the separately certified release adapter.

    The adapter checks admission and live gate again under the existing release
    lock. It must return True only for an independently verified activation.
    A dead process leaves the claim permanently consumed; there is no replay.
    """
    if not ledger.claim_once(candidate, facts, **policy):
        return False
    verified = False
    try:
        verified = invoke() is True
        return verified
    finally:
        ledger.record_result(candidate, verified_deployed=verified)
