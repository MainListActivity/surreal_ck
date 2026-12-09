#!/usr/bin/env python3
"""Real, local D50 acceptance. Never uses production directories, accounts or credentials."""
import argparse
import datetime as dt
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
    def backup(current=paths["current"], ok=True):
        return run([sys.executable, SCRIPT, "backup", "--evidence-dir", current,
                    "--remote", remote, "--rclone-config", config, "--custody-dir", paths["custody"],
                    "--scratch", paths["work"]], ok=ok)

    receipt = as_json(backup())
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

    def restore(current=paths["current"], ok=True, custody_receipt=recorded):
        return run([sys.executable, SCRIPT, "restore", "--remote", remote, "--rclone-config", config,
                    "--receipt", custody_receipt, "--current-evidence-dir", current, "--staging-parent", paths["restore"],
                    "--scratch", paths["work"]], ok=ok)

    def stage_loss(custody_receipt=recorded, ok=True):
        return run([sys.executable, SCRIPT, "stage-loss", "--remote", remote, "--rclone-config", config,
                    "--receipt", custody_receipt, "--staging-parent", paths["restore"],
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

    stale_source = scratch / "pre-delete-authority"
    shutil.copytree(paths["current"], stale_source)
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

    first_scope_name = str(first_scope.relative_to(late_stage))
    observed_delete = as_json(backup())
    old_record = json.loads(recorded.read_text())
    later_record = json.loads(Path(observed_delete["receipt"]).read_text())
    fence = paths["custody"] / "deletion-fences" / (first_scope_name + ".sha256")
    if old_record["deletions"] or later_record["deletions"] != {first_scope_name: fence.read_text()}:
        raise RuntimeError("The second backup did not independently witness the new deletion")
    if fence.read_text() != live_tombstoned[first_scope_name + "/audit/delete-intent.json"]:
        raise RuntimeError("Custody fence is not bound to the genuine encrypted delete intent")
    stale_restore = restore(stale_source, ok=False)
    stale_backup = backup(stale_source, ok=False)
    for result in (stale_restore, stale_backup):
        if "contradicts durable deletion fence" not in result.stderr:
            raise RuntimeError("Pre-delete source did not fail at the monotonic deletion fence")
    if inventory(paths["current"]) != live_tombstoned or fence.read_text() != later_record["deletions"][first_scope_name]:
        raise RuntimeError("Rollback attempt changed the permanent custody fence or current source")
    report("independent_custody_rejects_stale_source", later_snapshot_sha256=observed_delete["sha256"],
           stale_restore_exit=stale_restore.returncode, stale_backup_exit=stale_backup.returncode,
           custody_fences=len(later_record["deletions"]))
    # Dispose of every source-vault copy before testing the whole-volume-loss mode.
    for prior in (paths["current"], stale_source, seed_export_dir, untrusted):
        shutil.rmtree(prior)
    loss = as_json(stage_loss())
    loss_path = Path(loss["stage"])
    blocked_tar = loss_path / "BLOCKED-ciphertext.tar"
    if (not loss_path.is_relative_to(paths["restore"]) or not loss["blocked"]
            or loss["known_deleted_scopes"] != 1
            or {p.name for p in loss_path.iterdir()} !=
               {"BLOCKED-ciphertext.tar", "BLOCKED-NO-CURRENT-DELETION-AUTHORITY"}):
        raise RuntimeError("Whole-volume-loss path returned a mountable vault or failed to block")
    neighbor_manifest = json.loads((neighbor_pkg / "manifest.json").read_text())
    b_prefix = f"v1/{neighbor_manifest['workspace']}/{neighbor_manifest['meeting']}/"
    a_prefix = first_scope_name + "/"
    is_payload = lambda name, prefix: name.startswith((prefix + "files/", prefix + "chunks/"))
    with tarfile.open(snapshot) as original, tarfile.open(blocked_tar) as blocked:
        before = {m.name: (m.size, hashlib.sha256(original.extractfile(m).read()).hexdigest()) for m in original}
        after = {m.name: (m.size, hashlib.sha256(blocked.extractfile(m).read()).hexdigest()) for m in blocked}
    if before.keys() != after.keys() or any(x.endswith("/root.sha256") for x in after):
        raise RuntimeError("Blocked output leaks trusted roots or has missing/unexpected paths")
    masked = sum(is_payload(name, a_prefix) and before[name][0] > 0 and value[0] == 0
                 for name, value in after.items())
    if (not masked or masked != len(first_payloads)
            or any(value[0] != 0 for name, value in after.items() if is_payload(name, a_prefix))
            or any(value != before[name] for name, value in after.items() if not is_payload(name, a_prefix))
            or not any(value[0] > 0 for name, value in after.items() if is_payload(name, b_prefix))):
        raise RuntimeError("Loss staging revived a deleted payload or modified another room's ciphertext")
    failed_export = fixture("export", loss_path, scratch / "blocked-must-not-download.tar",
                            package=neighbor_pkg, root=neighbor_info["root"], ok=False)
    if (scratch / "blocked-must-not-download.tar").exists():
        raise RuntimeError("Loss mode produced a downloadable package")
    report("whole_volume_loss_emits_only_blocked_ciphertext", stage_tar_sha256=sha(blocked_tar),
           deleted_scopes=loss["known_deleted_scopes"], deleted_payloads_zeroed=masked,
           unchanged_neighbor_ciphertext=True, trusted_root_files=0, restored_live_vault=False,
           download_exit=failed_export.returncode)

    expired_stamp = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=36)).strftime("%Y%m%dT%H%M%SZ")
    expired = dict(old_record, object=f"meeting-evidence-{expired_stamp}-{'a' * 32}.tar")
    expired_receipt = paths["custody"] / (expired["object"] + ".receipt.json")
    expired_receipt.write_text(json.dumps(expired))
    expired_result = stage_loss(expired_receipt, ok=False)
    if "outside 35-day restore window" not in expired_result.stderr:
        raise RuntimeError("Aged backup did not fail at the 35-day window")
    report("expired_snapshot_cannot_stage", snapshot_age_days=36, exit=expired_result.returncode)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic-tar", type=Path, required=True, help="Previously independently verified synthetic TAR only")
    parser.add_argument("--root", required=True, help="The earlier trusted root, independently obtained, not extracted from the tar")
    parser.add_argument("--prepare-only", action="store_true", help="Verify only original media reconstruction and the second sample")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="d50-qa-") as workspace:
        exercise(args, Path(workspace).resolve())
