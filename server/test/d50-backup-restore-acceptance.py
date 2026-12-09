#!/usr/bin/env python3
"""Real, local D50 acceptance. Never uses production directories, accounts or credentials."""
import argparse
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/deploy/meeting-evidence-backup.py"
VERIFY = ROOT / "scripts/verify-meeting-evidence.py"
FIXTURE = ROOT / "server/test/d50-vault-fixture.ts"


def run(args, *, ok=True, extra_env=None):
    env = dict(os.environ)
    env.update(extra_env or {})
    result = subprocess.run([str(v) for v in args], cwd=ROOT, env=env, capture_output=True, text=True, timeout=90)
    if (result.returncode == 0) != ok:
        raise RuntimeError(f"{Path(str(args[0])).name}: unexpected {result.returncode}: {result.stderr[-1300:]}")
    return result


def report(event, **values):
    print(json.dumps({"event": event, **values}, ensure_ascii=False), flush=True)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(root):
    return {str(path.relative_to(root)): sha(path) for path in sorted(root.rglob("*")) if path.is_file()}


def unpack(tar, dst):
    dst.mkdir(mode=0o700)
    with tarfile.open(tar) as data:
        for item in data.getmembers():
            if not item.isfile() or "/" in item.name or item.name in ("", ".", ".."):
                raise RuntimeError("Unexpected path in synthetic evidence tar")
        data.extractall(dst, filter="data")


def as_json(result):
    return json.loads(result.stdout.strip().splitlines()[-1])


def exercise(args, scratch):
    os.umask(0o077)
    paths = {name: scratch / name for name in ("current", "custody", "work", "restore", "rclone-local", "missing-current")}
    for path in paths.values():
        path.mkdir(mode=0o700)
    key = scratch / "vault-key"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    wrong_key = scratch / "wrong-vault-key"
    wrong_key.write_bytes(os.urandom(32))
    wrong_key.chmod(0o600)
    config = scratch / "rclone.conf"
    config.write_text(f"[qa]\ntype = alias\nremote = {paths['rclone-local']}\n", encoding="utf-8")
    config.chmod(0o600)
    (paths["rclone-local"] / "bucket" / "meeting-evidence").mkdir(parents=True, mode=0o700)
    source = scratch / "authenticated-package"
    unpack(args.synthetic_tar, source)
    run([sys.executable, VERIFY, source, "--trusted-root", args.root])
    if sha(source / "manifest.json") != args.root:
        raise RuntimeError("Original independently trusted root mismatch")

    def fixture(op, directory, result=None, current_key=key, ok=True, package=source, root=args.root):
        command = ["bun", "run", "--no-env-file", "--preload", ROOT / "server/test/setup-env.ts", FIXTURE, op,
                   package, directory, current_key, root]
        if result is not None:
            command.append(result)
        return run(command, ok=ok)

    initial = as_json(fixture("seed", paths["current"]))
    neighbor_tar = scratch / "neighbor.tar"
    neighbor_info = as_json(fixture("seed-neighbor", paths["current"], neighbor_tar))
    if neighbor_info["root"] == args.root:
        raise RuntimeError("Neighbor does not have its own independently captured root")
    neighbor_pkg = scratch / "authenticated-neighbor"
    unpack(neighbor_tar, neighbor_pkg)
    run([sys.executable, VERIFY, neighbor_pkg, "--trusted-root", neighbor_info["root"]])
    if initial["root"] != args.root:
        raise RuntimeError("Original sealed root was not reconstructed")
    # Export into a second disposable evidence tree because normal download emits audit objects.
    seed_export_dir = scratch / "seed-export-copy"
    shutil.copytree(paths["current"], seed_export_dir)
    seed_export = scratch / "seed-export.tar"
    fixture("export", seed_export_dir, seed_export)
    if seed_export.read_bytes() != args.synthetic_tar.read_bytes():
        raise RuntimeError("Real reconstructed source vault package differs from earlier synthetic TAR")
    seed_source_bytes = inventory(paths["current"])
    if not seed_source_bytes:
        raise RuntimeError("No encrypted source objects")
    report("fixture_preflight", first_root=args.root, neighbor_root=neighbor_info["root"],
           sealed_rooms=2, independently_verified_neighbor=True,
           original_tar_sha256=sha(seed_export), encrypted_vault_objects=len(seed_source_bytes))
    if args.prepare_only:
        return
    remote = "qa:bucket/meeting-evidence"
    receipt = as_json(run([sys.executable, SCRIPT, "backup", "--evidence-dir", paths["current"],
                          "--remote", remote, "--rclone-config", config, "--custody-dir", paths["custody"],
                          "--scratch", paths["work"]]))
    recorded = Path(receipt["receipt"])
    if not recorded.is_relative_to(paths["custody"]) or not recorded.is_file():
        raise RuntimeError("No independent-custody receipt")
    remote_files = [x for x in paths["rclone-local"].rglob("*") if x.is_file()]
    matching = [x for x in remote_files if sha(x) == receipt["sha256"]]
    if len(matching) != 1:
        raise RuntimeError("Exact reported snapshot SHA does not identify a unique remote object")
    snapshot = matching[0]
    exact_source = inventory(paths["current"])
    if exact_source != seed_source_bytes:
        raise RuntimeError("Backup changed current evidence objects")
    report("backup_real_rclone_alias_and_independent_receipt", snapshot_sha256=receipt["sha256"], bytes=snapshot.stat().st_size,
           encrypted_source_objects=len(exact_source), receipt_sha256=sha(recorded))

    def restore(current=paths["current"], ok=True):
        return run([sys.executable, SCRIPT, "restore", "--remote", remote, "--rclone-config", config,
                    "--receipt", recorded, "--current-evidence-dir", current, "--staging-parent", paths["restore"],
                    "--scratch", paths["work"]], ok=ok)

    restored = as_json(restore())
    stage = Path(restored["stage"])
    quarantine = stage / "quarantine"
    if (not stage.is_relative_to(paths["restore"]) or not (stage / "QUARANTINE-NOT-FOR-SERVING").is_file()
            or not (quarantine / "v1").is_dir() or inventory(paths["current"]) != exact_source):
        raise RuntimeError("Restore did not keep current evidence intact and quarantine separate")
    if inventory(quarantine) != exact_source:
        raise RuntimeError("Restored encrypted object paths or bytes differ")
    export = scratch / "restored.tar"
    fixture("export", quarantine, export)
    restored_dir = scratch / "restored-verified"
    unpack(export, restored_dir)
    run([sys.executable, VERIFY, restored_dir, "--trusted-root", args.root])
    if export.read_bytes() != args.synthetic_tar.read_bytes():
        raise RuntimeError("Restored fully decrypted export differs from original package bytes")
    report("restored_encrypted_objects_match_and_export_verifies", root=args.root, original_tar_sha256=sha(args.synthetic_tar),
           restored_tar_sha256=sha(export), tar_bytes=export.stat().st_size, encrypted_object_count=len(exact_source))

    fixture("export", quarantine, scratch / "wrong-key.tar", current_key=wrong_key, ok=False)
    wrong_root = ("0" if args.root[0] != "0" else "1") + args.root[1:]
    wrong = run([sys.executable, VERIFY, restored_dir, "--trusted-root", wrong_root], ok=False)
    media = restored_dir / "archive.mp4"
    raw_media = bytearray(media.read_bytes())
    raw_media[len(raw_media) // 2] ^= 1
    media.write_bytes(raw_media)
    tamper = run([sys.executable, VERIFY, restored_dir, "--trusted-root", args.root], ok=False)
    original_snapshot = snapshot.read_bytes()
    compromised = bytearray(original_snapshot)
    compromised[len(compromised) // 2] ^= 1
    snapshot.write_bytes(compromised)
    try:
        tampered_snapshot = restore(ok=False)
    finally:
        snapshot.write_bytes(original_snapshot)
    report("negative_proofs_rejected", wrong_workspace_key=True, wrong_trusted_root_exit=wrong.returncode,
           tampered_extracted_artifact_exit=tamper.returncode, tampered_remote_snapshot_exit=tampered_snapshot.returncode)

    deleted = as_json(fixture("delete", paths["current"]))
    live_tombstoned = inventory(paths["current"])
    later = as_json(restore())
    late_stage = Path(later["stage"]) / "quarantine"
    if not late_stage.is_relative_to(paths["restore"]) or inventory(paths["current"]) != live_tombstoned:
        raise RuntimeError("Restore mutated trusted current tombstone state")
    retained = as_json(fixture("deleted", late_stage))
    first_manifest = json.loads((source / "manifest.json").read_text())
    first_scope = late_stage / "v1" / first_manifest["workspace"] / first_manifest["meeting"]
    first_payloads = [p for name in ("files", "chunks") for p in (first_scope / name).rglob("*") if p.is_file()]
    if any(p.stat().st_size != 0 for p in first_payloads):
        raise RuntimeError("Deleted room regained encrypted media payload after restore")
    neighbor_export = scratch / "neighbor-restored.tar"
    fixture("export", late_stage, neighbor_export, package=neighbor_pkg, root=neighbor_info["root"])
    neighbor_restored = scratch / "neighbor-restored"
    unpack(neighbor_export, neighbor_restored)
    run([sys.executable, VERIFY, neighbor_restored, "--trusted-root", neighbor_info["root"]])
    if neighbor_export.read_bytes() != neighbor_tar.read_bytes():
        raise RuntimeError("Neighbor package changed during tombstone filtering")
    report("post_backup_tombstone_survives_restore_and_neighbor_package_still_verifies",
           deleted=deleted, restored=retained, current_state_unchanged=True, neighbor_root=neighbor_info["root"],
           neighbor_tar_sha256=sha(neighbor_export), retained_zero_byte_tombstones=len(first_payloads))
    missing = restore(paths["missing-current"], ok=False)
    untrusted = scratch / "mutated-current-authority"
    shutil.copytree(paths["current"], untrusted)
    degraded_root = untrusted / "v1" / first_manifest["workspace"] / first_manifest["meeting"] / "root.sha256"
    degraded_bytes = bytearray(degraded_root.read_bytes())
    degraded_bytes[-1] ^= 1
    degraded_root.write_bytes(degraded_bytes)
    invalid = restore(untrusted, ok=False)
    report("missing_or_altered_current_authority_cannot_restore_media", missing_exit=missing.returncode,
           altered_receipt_bound_root_exit=invalid.returncode)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic-tar", type=Path, required=True, help="Previously independently verified synthetic TAR only")
    parser.add_argument("--root", required=True, help="The earlier trusted root, independently obtained, not extracted from the tar")
    parser.add_argument("--prepare-only", action="store_true", help="Verify only original media reconstruction and the second sample")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="d50-qa-") as workspace:
        exercise(args, Path(workspace).resolve())
