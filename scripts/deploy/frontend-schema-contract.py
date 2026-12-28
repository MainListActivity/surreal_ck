#!/usr/bin/env python3
"""Machine verification of a certified target's web schema contract.

The only historical undeclared exemption is an explicitly verified old web
release. Newly declared releases must have a valid version and a fresh
same-run protected-origin readback. This script does not contact production.
"""
import argparse
import datetime as dt
import json
from pathlib import Path
import re
import subprocess
import sys

DECLARATION = "web/workspace-schema-contract.json"
LEGACY_RELEASES = {"837dfb6f1ce552138aa773dc02b6c5735b8dc5f9": 118}
SHA = re.compile(r"^[0-9a-f]{40}$")
DEPLOYMENT = re.compile(r"^[1-9][0-9]*-[1-9][0-9]*$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
UTC = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$")
MAX_AGE_SECONDS = 30 * 60
ISSUES = {"inventory-unreadable", "inventory-changed", "implicated-database-missing",
          "duplicate-registration", "unknown-status", "pending-registration", "physical-identity-mismatch",
          "version-unconfirmed", "below-minimum", "reserve-version-mismatch", "read-failed"}
COUNT_KEYS = {"workspaces", "reserves", "checked", "paused", "blocked", "ignoredUnregistered",
              "minimumObserved", "maximumObserved"}
RECEIPT_KEYS = {"format", "targetSha", "deploymentId", "generatedAt", "minimumSchemaVersion", "stable",
                "inventoryDigest", "pass", "counts", "issues"}


class Refused(Exception):
    """Only fixed, non-sensitive failure messages are safe for public logs."""


def object_pairs(items):
    out = {}
    for key, value in items:
        if key in out:
            raise Refused("duplicate JSON property")
        out[key] = value
    return out


def parse_json(raw):
    if not isinstance(raw, (str, bytes)) or len(raw) > 64 * 1024:
        raise Refused("unexpected JSON size")
    try:
        return json.loads(raw, object_pairs_hook=object_pairs)
    except (ValueError, UnicodeDecodeError) as exc:
        raise Refused("invalid JSON") from exc


def integer(value):
    return type(value) is int and 0 <= value <= 2**53 - 1


def contract_for(sha, declaration):
    if not SHA.fullmatch(sha):
        raise Refused("target commit identity is invalid")
    if declaration is None:
        if sha not in LEGACY_RELEASES:
            raise Refused("target web schema declaration is missing")
        return {"targetSha": sha, "minimumSchemaVersion": LEGACY_RELEASES[sha],
                "requireReadback": False, "legacy": True}
    document = parse_json(declaration)
    if not isinstance(document, dict) or set(document) != {"formatVersion", "minimumWorkspaceSchemaVersion"}:
        raise Refused("target web schema declaration has an invalid shape")
    minimum = document["minimumWorkspaceSchemaVersion"]
    if type(document["formatVersion"]) is not int or document["formatVersion"] != 1 or not integer(minimum) or minimum < 119:
        raise Refused("target web schema declaration is not an authorized minimum")
    return {"targetSha": sha, "minimumSchemaVersion": minimum, "requireReadback": True, "legacy": False}


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)


def read_contract(repo, sha):
    if not SHA.fullmatch(sha):
        raise Refused("target commit identity is invalid")
    commit = git(repo, "rev-parse", "--verify", f"{sha}^{{commit}}")
    if commit.returncode or commit.stdout.decode().strip() != sha:
        raise Refused("exact target commit is unavailable")
    tree = git(repo, "ls-tree", sha, "--", DECLARATION)
    if tree.returncode:
        raise Refused("target web schema declaration could not be read")
    if not tree.stdout:
        return contract_for(sha, None)
    lines = tree.stdout.decode().strip().splitlines()
    if len(lines) != 1 or not lines[0].startswith(("100644 blob ", "100755 blob ")):
        raise Refused("target web schema declaration is not a regular file")
    content = git(repo, "show", f"{sha}:{DECLARATION}")
    if content.returncode:
        raise Refused("target web schema declaration could not be read")
    return contract_for(sha, content.stdout)


def verify_receipt(contract, receipt, deployment_id, now=None):
    if not DEPLOYMENT.fullmatch(deployment_id):
        raise Refused("deployment identity is invalid")
    if not contract["requireReadback"]:
        if contract["targetSha"] not in LEGACY_RELEASES:
            raise Refused("unknown declaration exemption")
        return
    if not isinstance(receipt, dict) or set(receipt) != RECEIPT_KEYS:
        raise Refused("machine readiness receipt is missing or invalid")
    if (receipt["format"] != "workspace-frontend-readiness-v1" or receipt["targetSha"] != contract["targetSha"]
            or receipt["deploymentId"] != deployment_id or not integer(receipt["minimumSchemaVersion"])
            or receipt["minimumSchemaVersion"] != contract["minimumSchemaVersion"]
            or receipt["pass"] is not True or receipt["stable"] is not True
            or not isinstance(receipt["inventoryDigest"], str) or not DIGEST.fullmatch(receipt["inventoryDigest"])):
        raise Refused("machine readiness identity or result did not verify")
    generated = receipt["generatedAt"]
    if not isinstance(generated, str) or not UTC.fullmatch(generated):
        raise Refused("machine readiness timestamp is invalid")
    try:
        stamped = dt.datetime.fromisoformat(generated.replace("Z", "+00:00"))
    except ValueError as exc:
        raise Refused("machine readiness timestamp is invalid") from exc
    age = ((now or dt.datetime.now(dt.timezone.utc)) - stamped).total_seconds()
    if age < 0 or age > MAX_AGE_SECONDS:
        raise Refused("machine readiness receipt is stale; perform a fresh protected readback")
    counts, issues = receipt["counts"], receipt["issues"]
    if not isinstance(counts, dict) or set(counts) != COUNT_KEYS or not isinstance(issues, dict) or set(issues) != ISSUES:
        raise Refused("machine readiness counts are invalid")
    if any(not integer(counts[k]) for k in COUNT_KEYS - {"minimumObserved", "maximumObserved"}):
        raise Refused("machine readiness counts are invalid")
    if any(not integer(value) or value != 0 for value in issues.values()):
        raise Refused("machine readiness has unresolved results")
    if counts["checked"] != counts["workspaces"] + counts["reserves"] or counts["blocked"] != 0 or counts["paused"] > counts["workspaces"]:
        raise Refused("machine readiness did not cover all registrations")
    observed_min, observed_max = counts["minimumObserved"], counts["maximumObserved"]
    if counts["checked"]:
        if (not integer(observed_min) or not integer(observed_max)
                or observed_min < contract["minimumSchemaVersion"] or observed_min > observed_max):
            raise Refused("machine readiness actual version is insufficient or unknown")
    elif observed_min is not None or observed_max is not None:
        raise Refused("machine readiness empty inventory has inconsistent versions")



def public_diagnostic_summary(contract, receipt, deployment_id):
    """Failure diagnostics are never admission evidence. Only typed counts
    from the exact target/attempt may be projected to public logs."""
    if not DEPLOYMENT.fullmatch(deployment_id) or not isinstance(receipt, dict) or set(receipt) != RECEIPT_KEYS:
        raise Refused("machine diagnostic shape is invalid")
    if (receipt["format"] != "workspace-frontend-readiness-v1" or receipt["targetSha"] != contract["targetSha"]
            or receipt["deploymentId"] != deployment_id or receipt["minimumSchemaVersion"] != contract["minimumSchemaVersion"]):
        raise Refused("machine diagnostic identity is invalid")
    counts, issues = receipt["counts"], receipt["issues"]
    if (not isinstance(counts, dict) or set(counts) != COUNT_KEYS or
            not isinstance(issues, dict) or set(issues) != ISSUES):
        raise Refused("machine diagnostic counts are invalid")
    for key, value in counts.items():
        if not integer(value) and not (key in {"minimumObserved", "maximumObserved"} and value is None):
            raise Refused("machine diagnostic counts are invalid")
    if not all(integer(value) for value in issues.values()):
        raise Refused("machine diagnostic issue counts are invalid")
    return {"counts": counts, "issues": issues}


def verify_build(contract, built, deployment_id):
    if not DEPLOYMENT.fullmatch(deployment_id) or not isinstance(built, dict):
        raise Refused("built web release identity is invalid")
    if built.get("sha") != contract["targetSha"] or built.get("deploymentId") != deployment_id:
        raise Refused("built web release identity does not match the target")
    if contract["legacy"]:
        if "minimumWorkspaceSchemaVersion" in built:
            raise Refused("historical artifact does not match its certified contract")
    elif not integer(built.get("minimumWorkspaceSchemaVersion")) or built["minimumWorkspaceSchemaVersion"] != contract["minimumSchemaVersion"]:
        raise Refused("built web schema declaration does not match the target")


def file_json(path):
    if not path:
        return None
    try:
        return parse_json(Path(path).read_bytes())
    except OSError as exc:
        raise Refused("machine evidence file unavailable") from exc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["resolve", "verify", "verify-build", "diagnostic-summary"])
    parser.add_argument("--repo", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--deployment-id")
    parser.add_argument("--receipt")
    parser.add_argument("--runtime")
    args = parser.parse_args()
    try:
        contract = read_contract(args.repo, args.sha)
        if args.command == "verify":
            # Historical exact exemption never tries to access a receipt path,
            # host or database; all existing independent release gates remain.
            receipt = file_json(args.receipt) if contract["requireReadback"] else None
            verify_receipt(contract, receipt, args.deployment_id or "")
        elif args.command == "verify-build":
            verify_build(contract, file_json(args.runtime), args.deployment_id or "")
        elif args.command == "diagnostic-summary":
            summary = public_diagnostic_summary(contract, file_json(args.receipt), args.deployment_id or "")
            print(json.dumps(summary, separators=(",", ":")))
            return 0
        print(json.dumps(contract, separators=(",", ":")))
    except (Refused, OSError, UnicodeError, ValueError) as exc:
        # Refused strings above are fixed; do not relay subprocess/file data.
        print("frontend schema contract refused: " + (str(exc) if isinstance(exc, Refused) else "unconfirmed input"), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
