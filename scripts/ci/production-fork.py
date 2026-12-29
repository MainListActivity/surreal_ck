#!/usr/bin/env python3
"""Single fail-closed pin for production-equivalent fork binaries and OCI images in CI."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
IMAGE_REPO = "ghcr.io/mainlistactivity/surrealdb-native-quota"
RELEASE_REPO = "MainListActivity/surreal_ck"
MEMORY_RELEASE_REPO = "MainListActivity/surrealdb"
AMD64_ASSET = "surreal-native-quota.linux-amd64.tgz"
CI_MEMORY_ASSET = "surreal-native-quota-ci-only-memory.linux-amd64.tgz"
CI_MEMORY_MANIFEST = f"{CI_MEMORY_ASSET}.role.json"
CI_MEMORY_ROLE = "ci-only-memory"
CI_MEMORY_FEATURES = ["allocator", "jwks", "cjk", "storage-rocksdb", "storage-tikv", "storage-mem", "cli"]
CI_MEMORY_RUN = re.compile(r"https://github\.com/MainListActivity/surrealdb/actions/runs/[1-9][0-9]{0,19}")
CI_MEMORY_MANIFEST_LIMIT = 8192
LEGACY_MEMORY_COMMIT = "eab8473e4d4e9f0bfecde6013862ff18a7a676a9"
OCI_ASSET = "native-quota-image.oci.tar"
SHA256 = re.compile("[0-9a-f]{64}")
COMMIT = re.compile("[0-9a-f]{40}")
VERSION = re.compile(r"(?:[0-9]{1,3}\.){2}[0-9]{1,3}-native-quota\.[0-9]{1,3}\+sha\.([0-9a-f]{12,40})")
INDEX_TYPE = "application/vnd.oci.image.index.v1+json"
MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json"
CONFIG_TYPE = "application/vnd.oci.image.config.v1+json"
CLI_HASH_FIELDS = ("amd64_archive_sha256", "amd64_binary_sha256")
CLI_FIELDS = {"release_repository", "release_tag", "commit", "version", *CLI_HASH_FIELDS}
LIMIT_JSON = 1024 * 1024


class VerificationError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON field")
        result[key] = value
    return result


def parse_object(raw):
    obj = json.loads(raw, object_pairs_hook=unique_object)
    require(isinstance(obj, dict), "expected a JSON object")
    return obj


def matching(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value)


def validate_cli_pin(pin, *, memory=False):
    approved_repo = MEMORY_RELEASE_REPO if memory else RELEASE_REPO
    require(pin["release_repository"] == approved_repo, "unapproved fork release repository")
    require(matching(COMMIT, pin["commit"]), "fork source commit must be a full Git SHA")
    version = matching(VERSION, pin["version"])
    require(version and pin["commit"].startswith(version[1]), "fork CLI version does not match commit")
    if memory:
        expected_tag = "sck-" + pin["version"].split("+", 1)[0]
        if "role_manifest_sha256" in pin:
            expected_tag += f"-{CI_MEMORY_ROLE}-cli-{pin['commit'][:12]}"
            require(matching(SHA256, pin["role_manifest_sha256"]), "invalid CI-only role manifest SHA-256")
        require(pin["release_tag"] == expected_tag, "memory compatibility release tag does not match version")
        if "role_manifest_sha256" not in pin:
            require(pin["commit"] == LEGACY_MEMORY_COMMIT,
                    "a role manifest is required except for the existing legacy memory pin")
        require(isinstance(pin["reason"], str) and pin["reason"].strip(),
                "memory compatibility must document why it is pinned separately")
    else:
        require(pin["release_tag"] == "native-quota-runtime-" + pin["commit"][:12], "fork release tag does not match commit")
    for field in CLI_HASH_FIELDS:
        require(matching(SHA256, pin[field]), f"invalid SHA-256 field: {field}")


def load_pin(pin_path=HERE / "production-fork.json", env_path=HERE.parent.parent / ".env.example"):
    pin = parse_object(pin_path.read_bytes())
    expected_fields = {*CLI_FIELDS, "schema", "image_index_digest", "oci_archive_sha256", "memory_compat"}
    require(set(pin) == expected_fields and type(pin["schema"]) is int and pin["schema"] == 1,
            "invalid production-fork.json schema")
    validate_cli_pin(pin)
    memory = pin["memory_compat"]
    memory_fields = {*CLI_FIELDS, "reason"}
    require(isinstance(memory, dict) and set(memory) in (memory_fields, memory_fields | {"role_manifest_sha256"}),
            "invalid memory compatibility pin schema")
    validate_cli_pin(memory, memory=True)
    if "role_manifest_sha256" in memory:
        require(memory["commit"] == pin["commit"], "CI-only memory must use the same full source commit as production")
    require(all(memory[field] != pin[field] for field in CLI_HASH_FIELDS),
            "production and memory archive and ELF SHA-256 pins must be distinct")
    require(matching(SHA256, pin["oci_archive_sha256"]), "invalid OCI archive SHA-256")
    index = pin["image_index_digest"]
    require(isinstance(index, str) and index.startswith("sha256:") and matching(SHA256, index[7:]),
            "invalid OCI image index digest")
    env_references = [line for line in env_path.read_text(encoding="utf-8").splitlines()
                      if line.startswith(f"# {IMAGE_REPO}@")]
    require(len(env_references) == 1, ".env.example must record exactly one production fork image reference")
    require(env_references[0] == f"# {IMAGE_REPO}@{index}",
            "production fork image digest differs between .env.example and production-fork.json")
    return pin


def sha256(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def verify_digest(path, expected, description):
    require(sha256(path) == expected, f"{description} SHA-256 mismatch")


def download(pin, asset, output):
    # The caller deliberately selects an already validated pin. There are no alternate mirrors
    # or downgrade paths on download errors; the production OCI never uses the memory profile.
    repository = pin["release_repository"]
    if repository == RELEASE_REPO:
        permitted = {AMD64_ASSET, OCI_ASSET}
    elif repository == MEMORY_RELEASE_REPO:
        permitted = ({CI_MEMORY_ASSET, CI_MEMORY_MANIFEST} if "role_manifest_sha256" in pin else {AMD64_ASSET})
    else:
        permitted = set()
    require(asset in permitted, "unapproved fork release repository or artifact")
    url = f"https://github.com/{repository}/releases/download/{pin['release_tag']}/{asset}"
    size_limit = ["--max-filesize", str(CI_MEMORY_MANIFEST_LIMIT)] if asset == CI_MEMORY_MANIFEST else []
    # Bound each acquisition and the whole retry series, without retrying any
    # digest/manifest verification or falling back to a different artifact.
    # OCI images have a distinct, larger existing per-transfer budget.
    attempt_seconds = 180 if asset == OCI_ASSET else 60
    subprocess.run(["curl", "--fail", "--silent", "--show-error", "--location", "--globoff",
                    "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "10",
                    "--max-time", str(attempt_seconds), "--retry", "1", "--retry-connrefused",
                    "--retry-max-time", str(attempt_seconds + 5),
                    *size_limit, "--output", str(output), url], check=True, timeout=attempt_seconds * 2 + 10)


def verify_version(pin, text):
    expect = pin["version"]
    observed = text.strip()
    require(observed in (f"{expect} for linux on x86_64", f"{expect} for linux on amd64"),
            "fork runtime version, commit or Linux/amd64 platform mismatch")
    return observed


def verify_ci_memory_manifest(pin, path):
    # Hash and parse the same bounded bytes; the sidecar is not its own trust root.
    with path.open("rb") as stream:
        raw = stream.read(CI_MEMORY_MANIFEST_LIMIT + 1)
    require(0 < len(raw) <= CI_MEMORY_MANIFEST_LIMIT, "invalid CI-only role manifest size")
    require(hashlib.sha256(raw).hexdigest() == pin["role_manifest_sha256"],
            "CI-only role manifest SHA-256 mismatch")
    manifest = parse_object(raw)
    fields = {"schema", "role", "commit", "version", "platform", "features", "asset",
              "archive_sha256", "binary_sha256", "workflow_run"}
    require(set(manifest) == fields and type(manifest["schema"]) is int and manifest["schema"] == 1,
            "invalid CI-only role manifest schema")
    require(manifest["role"] == CI_MEMORY_ROLE, "expected CI-only memory role")
    require(manifest["commit"] == pin["commit"], "CI-only role manifest source commit mismatch")
    require(manifest["platform"] == "linux/amd64", "CI-only role manifest platform mismatch")
    require(manifest["features"] == CI_MEMORY_FEATURES, "CI-only role manifest features mismatch")
    require(manifest["asset"] == CI_MEMORY_ASSET, "CI-only role manifest asset mismatch")
    require(manifest["archive_sha256"] == pin["amd64_archive_sha256"], "CI-only role manifest archive digest mismatch")
    require(manifest["binary_sha256"] == pin["amd64_binary_sha256"], "CI-only role manifest binary digest mismatch")
    require(matching(CI_MEMORY_RUN, manifest["workflow_run"]), "invalid CI-only role manifest workflow run")
    require(isinstance(manifest["version"], str), "invalid CI-only role manifest version")
    return verify_version(pin, manifest["version"])


def verify_binary(pin, binary, *, execute=True):
    verify_digest(binary, pin["amd64_binary_sha256"], "fork ELF binary")
    with binary.open("rb") as stream:
        header = stream.read(20)
    # ELF64, little-endian, and e_machine == EM_X86_64. Never run a mismatched executable.
    require(header[:6] == b"\x7fELF\x02\x01" and header[18:20] == b"\x3e\x00",
            "fork binary is not ELF64 x86-64")
    if not execute:
        return None
    result = subprocess.run([str(binary.resolve()), "version"], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=True, text=True, timeout=10)
    return verify_version(pin, result.stdout)


def extract_binary(pin, archive_path, output):
    verify_digest(archive_path, pin["amd64_archive_sha256"], "fork amd64 archive")
    with tarfile.open(archive_path, "r:gz") as archive:
        members = [entry for entry in archive.getmembers() if entry.name.removeprefix("./") == "surreal"]
        require(len(members) == 1 and members[0].isfile(), "fork archive must contain one regular surreal file")
        with archive.extractfile(members[0]) as source, output.open("xb") as dest:
            shutil.copyfileobj(source, dest)
    # Staging is private; verify independently of the outer tar before executing the file.
    output.chmod(0o755)
    return verify_binary(pin, output)


def archive_json(archive, path, descriptor=None):
    files = [entry for entry in archive.getmembers() if entry.name == path]
    require(len(files) == 1 and files[0].isfile() and 0 < files[0].size <= LIMIT_JSON,
            "missing, duplicated or oversized OCI metadata file")
    with archive.extractfile(files[0]) as member:
        raw = member.read()
    if descriptor is not None:
        require(files[0].size == descriptor.get("size") and
                "sha256:" + hashlib.sha256(raw).hexdigest() == descriptor.get("digest"),
                "OCI descriptor content SHA-256 or size mismatch")
    return parse_object(raw)


def descriptor_json(archive, descriptor, media_type):
    digest = descriptor.get("digest")
    require(descriptor.get("mediaType") == media_type and isinstance(digest, str)
            and digest.startswith("sha256:") and matching(SHA256, digest[7:]),
            "invalid OCI descriptor")
    return archive_json(archive, "blobs/sha256/" + digest[7:], descriptor)


def verify_oci(pin, path):
    verify_digest(path, pin["oci_archive_sha256"], "fork OCI archive")
    with tarfile.open(path, "r:") as archive:
        root = archive_json(archive, "index.json")
        descriptors = root.get("manifests") or []
        require(len(descriptors) == 1 and descriptors[0].get("digest") == pin["image_index_digest"],
                "OCI archive does not point at the pinned production index digest")
        index = descriptor_json(archive, descriptors[0], INDEX_TYPE)
        amd64 = [entry for entry in index.get("manifests") or []
                 if entry.get("platform", {}).get("os") == "linux" and
                 entry.get("platform", {}).get("architecture") == "amd64"]
        require(len(amd64) == 1, "OCI index must have exactly one Linux/amd64 manifest")
        manifest = descriptor_json(archive, amd64[0], MANIFEST_TYPE)
        config = descriptor_json(archive, manifest.get("config") or {}, CONFIG_TYPE)
        require(config.get("architecture") == "amd64" and config.get("os") == "linux",
                "OCI image config does not match Linux/amd64")
        labels = (config.get("config") or {}).get("Labels") or {}
        require(labels.get("org.opencontainers.image.revision") == pin["commit"],
                "OCI image full source commit differs from the production fork pin")
    return amd64[0]["digest"]


def write_env_file(pin, binary, path):
    value = str(binary.resolve())
    require("\r" not in value and "\n" not in value, "invalid runner fork path")
    with path.open("a", encoding="utf-8") as output:
        print(f"SURREAL_BINARY={value}", file=output)
        print(f"FORK_EXPECTED_COMMIT={pin['commit']}", file=output)
        print("RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS=1", file=output)
        print("RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS=1", file=output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    get = subs.add_parser("get")
    get.add_argument("field", choices=["commit", "image_index_digest"])
    binary = subs.add_parser("verify-binary")
    binary.add_argument("binary", type=Path)
    binary.add_argument("--checksum-only", action="store_true")
    subs.add_parser("verify-version")
    archive = subs.add_parser("verify-oci")
    archive.add_argument("oci", type=Path)
    fetch_oci = subs.add_parser("fetch-oci")
    fetch_oci.add_argument("oci", type=Path)
    extract = subs.add_parser("extract")
    extract.add_argument("output", type=Path)
    extract.add_argument("--github-env", type=Path)
    extract.add_argument("--compat-memory", action="store_true",
                         help="use the separate memory-engine fixture pin (never for production)")
    args = parser.parse_args()

    try:
        pin = load_pin()
        if args.command == "get":
            print(pin[args.field])
        elif args.command == "verify-binary":
            observed = verify_binary(pin, args.binary, execute=not args.checksum_only)
            if observed:
                print(observed)
        elif args.command == "verify-version":
            print(verify_version(pin, sys.stdin.read(256)))
        elif args.command == "verify-oci":
            print(f"verified production fork {pin['commit']} / image {pin['image_index_digest']} / amd64 {verify_oci(pin, args.oci)}")
        elif args.command in ("extract", "fetch-oci"):
            destination = args.output if args.command == "extract" else args.oci
            destination.parent.mkdir(parents=True, exist_ok=True)
            # Stage and validate in the destination filesystem; never publish an unverified file.
            with tempfile.TemporaryDirectory(prefix=".fork-verified-", dir=destination.parent) as work:
                work = Path(work)
                if args.command == "extract":
                    path = work / "surreal"
                    cli = pin["memory_compat"] if args.compat_memory else pin
                    manifest_version = None
                    asset = AMD64_ASSET
                    if args.compat_memory and "role_manifest_sha256" in cli:
                        manifest = work / CI_MEMORY_MANIFEST
                        download(cli, CI_MEMORY_MANIFEST, manifest)
                        manifest_version = verify_ci_memory_manifest(cli, manifest)
                        asset = CI_MEMORY_ASSET
                    archive = work / asset
                    download(cli, asset, archive)
                    version = extract_binary(cli, archive, path)
                    if manifest_version is not None:
                        require(version == manifest_version, "CI-only role manifest and binary version differ")
                    path.replace(destination)
                    if args.github_env:
                        write_env_file(cli, destination, args.github_env)
                    profile = "memory compatibility" if args.compat_memory else "production"
                    print(f"verified {profile} fork {cli['commit']}: {version}")
                else:
                    path = work / OCI_ASSET
                    download(pin, OCI_ASSET, path)
                    platform = verify_oci(pin, path)
                    path.replace(destination)
                    print(f"verified production fork {pin['commit']} / image {pin['image_index_digest']} / amd64 {platform}")
    except VerificationError as error:
        parser.exit(1, f"production fork verification failed: {error}\n")
    except (KeyError, AttributeError, TypeError, ValueError, OSError, tarfile.TarError, subprocess.SubprocessError):
        parser.exit(1, "production fork verification failed: unavailable or invalid source, artifact, or verifier\n")


if __name__ == "__main__":
    main()
