"""Pure policy for a one-time low-traffic retry. Not an entrypoint or a workflow.

A trusted adapter must certify its own evidence from immutable protected-main
runs; these predicates are not authentication. Never take facts from PR inputs.
Keep each row (terminal rows included) in durable storage with a UNIQUE key.
Persist the initial row with INSERT IF ABSENT; duplicate events cannot replace it
or extend its window. Apply every decision with CAS on the exact input state.
Only the winning pending->claimed transition may dispatch ONCE. A crash, unknown
dispatch result, or subsequent occupied meeting is NOT an automatic retry.
The release continues to enforce the ordinary live pre-activation meeting gate.
"""
from dataclasses import dataclass, replace
from hashlib import sha256
import re


@dataclass(frozen=True)
class Candidate:
    sha: str
    bundle_sha256: str
    quality_run: int
    quality_attempt: int
    source_run: int
    source_attempt: int

    def valid(self):
        return (isinstance(self.sha, str) and re.fullmatch("[a-f0-9]{40}", self.sha) is not None
                and isinstance(self.bundle_sha256, str)
                and re.fullmatch("[a-f0-9]{64}", self.bundle_sha256) is not None
                and all(type(x) is int and x > 0 for x in (
                    self.quality_run, self.quality_attempt, self.source_run, self.source_attempt)))

    @property
    def key(self):
        # Source reruns are NOT distinct one-shots for the same protected-main release.
        return sha256(("meeting-defer-v1:" + self.sha).encode("ascii")).hexdigest()


@dataclass(frozen=True)
class Evidence:
    # Authoritative latest certified candidate + current protected main, resolved independently.
    latest: Candidate | None
    main_head: str | None
    certified: bool | None
    bundle_verified: bool | None
    frozen: bool | None
    inflight_other: bool | None
    already_activated: bool | None


@dataclass(frozen=True)
class Slot:
    start: int       # Absolute UTC Unix seconds; never recompute on replay
    end: int
    deadline: int

    def valid(self):
        return all(type(t) is int and t > 0 for t in (self.start, self.end, self.deadline)) and self.start < min(self.end, self.deadline)


@dataclass(frozen=True)
class Row:
    candidate: Candidate
    slot: Slot
    phase: str
    reason: str


def fault(candidate, facts):
    if not isinstance(candidate, Candidate) or not candidate.valid():
        return "invalid_identity"
    if not isinstance(facts, Evidence) or facts.certified is not True or facts.bundle_verified is not True:
        return "uncertified_or_unavailable"
    # Python treats True == 1; validate evidence types before comparing identities.
    if (not isinstance(facts.latest, Candidate) or not facts.latest.valid()
            or facts.latest != candidate or facts.main_head != candidate.sha):
        return "changed_or_unknown_candidate"
    if facts.frozen is not False or facts.inflight_other is not False or facts.already_activated is not False:
        return "release_not_clear"
    return None


def defer(candidate, slot, facts, *, now, enabled, stage, outcome, original_attempt):
    """Return the proposed INSERT or None. Other failures keep ordinary failure handling."""
    if (enabled is not True or original_attempt is not True or stage != "before_activation"
            or outcome != "only_known_occupied_timeout" or fault(candidate, facts)
            or not isinstance(slot, Slot) or not slot.valid() or type(now) is not int
            or now <= 0 or now >= slot.start):
        return None
    return Row(candidate, slot, "pending", "occupied_timeout")


def claim(row, facts, *, now, enabled, live_gate):
    """Propose one CAS transition. Identity of row/unchanged value means NO dispatch.

    live_gate is a fresh, authoritative count classification. A pending row before
    its slot may wait; at the first due check a still occupied/unknown gate stops
    autonomous retry rather than consuming a second low-traffic window.
    """
    if row.phase != "pending":
        return row
    if enabled is not True:
        return replace(row, phase="stopped", reason="disabled")
    if not isinstance(row.slot, Slot) or not row.slot.valid() or type(now) is not int or now <= 0:
        return replace(row, phase="stopped", reason="invalid_clock_or_slot")
    if now >= min(row.slot.end, row.slot.deadline):
        return replace(row, phase="stopped", reason="expired")
    error = fault(row.candidate, facts)
    if error:
        return replace(row, phase="stopped", reason=error)
    if now < row.slot.start:
        return row
    if live_gate != "clear":
        return replace(row, phase="stopped", reason="still_occupied" if live_gate == "occupied" else "gate_unknown")
    return replace(row, phase="claimed", reason="single_attempt")


def finish(row, *, verified_deployed):
    if row.phase != "claimed":
        return row
    return replace(row, phase="done" if verified_deployed is True else "stopped",
                   reason="verified" if verified_deployed is True else "not_verified")
