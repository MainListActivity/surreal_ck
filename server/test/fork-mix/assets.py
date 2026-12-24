"""Pinned, release-only inputs for the disposable mixed-version test. Standard library only."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
PIN = runpy.run_path(str(ROOT / "scripts/ci/production-fork.py"))
V5 = "261ce7d03b9dc134eecdd0eaf6b8d7508f5afcdc"
CONSUMER = "9bc17ac351d525038c57ba29c5b642c271af5905"
TOOL_PINS = {
    "PD_BINARY": "6cfbad02195273ff9953c170c2a476e49cde958f37712a6c38b012d9749a9aac",
    "TIKV_BINARY": "8db87da89a54baf8034e7dbbaca6dc0fca9ed1f2a3041e03eaabff402bebd38b",
}
FIELDS = ("websockets", "pending_live", "http_in_flight", "write_transactions_open",
          "write_transactions_committing", "maintenance_tasks_in_flight")


def check(ok, why):
    if not ok:
        raise ValueError(why)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def json_unique(raw):
    return json.loads(raw, object_pairs_hook=PIN["unique_object"])


def release_url(value):
    u = urllib.parse.urlsplit(value)
    check(u.scheme == "https" and u.netloc == "github.com" and not u.query and not u.fragment
          and re.fullmatch(r"/MainListActivity/(surrealdb|surreal_ck)/releases/download/"
                           r"[A-Za-z0-9._+-]+/surreal-native-quota\.linux-amd64\.tgz", u.path)
          and not any(s in u.path.lower() for s in ("ci-only", "memory", "fixture")),
          "need the Linux/amd64 production-feature release archive, not a CI memory asset")
    return value


def v6_inputs(env):
    url = release_url(env["V6_URL"])
    commit, outer, inner = (env[k] for k in ("V6_COMMIT", "V6_SHA256", "V6_BINARY_SHA256"))
    check(bool(re.fullmatch("[a-f0-9]{40}", commit)) and commit != V5, "invalid v6 commit")
    for value in (outer, inner):
        check(bool(re.fullmatch("[a-f0-9]{64}", value)), "expected a full lowercase SHA-256")
    return url, {"commit": commit, "version": "4.0.1-native-quota.6+sha." + commit[:12],
                 "amd64_archive_sha256": outer, "amd64_binary_sha256": inner}


class ReleaseRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = urllib.parse.urlsplit(newurl)
        check(u.scheme == "https" and u.netloc == "release-assets.githubusercontent.com",
              "unexpected release redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def binaries(directory):
    url, six = v6_inputs(os.environ)
    five = PIN["load_pin"]()
    check(five["commit"] == V5, "v5 baseline changed; review before running")
    paths = {v: Path(os.environ[v]).resolve(strict=True) for v in TOOL_PINS}
    for v, expected in TOOL_PINS.items():
        PIN["verify_digest"](paths[v], expected, v)
    paths["v5"] = directory / "v5"
    subprocess.run([str(ROOT / "scripts/ci/extract-production-fork.sh"), str(paths["v5"])],
                   timeout=240, check=True)
    archive = directory / "v6.tar.gz"
    with urllib.request.build_opener(ReleaseRedirect()).open(url, timeout=90) as src, archive.open("xb") as dst:
        count = 0
        while chunk := src.read(1024 * 1024):
            count += len(chunk)
            check(count <= 512 * 1024 * 1024, "release archive exceeds 512 MiB")
            dst.write(chunk)
    paths["v6"] = directory / "v6"
    PIN["extract_binary"](six, archive, paths["v6"])  # both digests, ELF arch, exact version
    return paths, {"v5": five, "v6": six}


PRODUCTION_FEATURES = {"allocator", "jwks", "cjk", "storage-rocksdb", "storage-tikv"}


def check_build_receipt(path, expected_sha, six):
    check(bool(re.fullmatch("[0-9a-f]{64}", expected_sha)), "invalid build identity SHA-256")
    check(0 < path.stat().st_size <= 65536, "invalid build identity size")
    raw = path.read_bytes()
    check(digest(raw) == expected_sha, "build identity SHA-256 mismatch")
    doc = json_unique(raw)
    features = doc.get("build_features")
    if isinstance(features, str):
        features = list(filter(None, re.split(r"[, ]+", features.strip())))
    check(doc.get("git_sha") == six["commit"] and doc.get("storage_backend") == "tikv" and
          isinstance(features, list) and len(features) == len(PRODUCTION_FEATURES)
          and set(features) == PRODUCTION_FEATURES, "v6 build identity does not match production feature set")
    return sorted(features)


class Consumers:
    """Run only the two reviewed, pure Python predicates, never source a deployment script."""
    def __init__(self, checkout):
        base = ["git", "-C", str(checkout)]
        head = subprocess.check_output([*base, "rev-parse", "HEAD"], text=True).strip()
        check(head == CONSUMER, "expected the pinned #1257 checker checkout")
        self.programs = []
        for name in ("surrealdb-bg-update.sh", "surrealdb-blue-green.sh"):
            text = subprocess.check_output([*base, "show", head + ":scripts/deploy/" + name], text=True)
            matches = re.findall(r"^drained_zero\(\) \{\n  python3 -c '(.*?)'\n\}$", text, re.M | re.S)
            check(len(matches) == 1, "checker extraction failed for " + name)
            self.programs.append(matches[0])

    def decisions(self, raw):
        codes = [subprocess.run([sys.executable, "-I", "-c", program], input=raw,
                                capture_output=True, timeout=2).returncode for program in self.programs]
        check(all(code in (0, 1) for code in codes), "checker failed to run")
        return tuple(code == 0 for code in codes)

    def matrix(self):
        clean = {"draining": True, **dict.fromkeys(FIELDS, 0)}
        bad = [b'{"draining":true,"draining":false}', b'not JSON']
        for key in FIELDS:
            for value in (1, None, "0", False, -1):
                bad.append(json.dumps({**clean, key: value}).encode())
            bad.append(json.dumps({k: v for k, v in clean.items() if k != key}).encode())
            # Duplicate keys must fail even when *both* would individually pass.
            good = json.dumps(clean)
            bad.append((good[:-1] + ', "' + key + '":0}').encode())
        check(self.decisions(json.dumps(clean).encode()) == (True, True), "all-zero controls failed")
        for raw in bad:
            check(self.decisions(raw) == (False, False), "invalid state allowed a stop")
        # Independent per-field observations; a busy HTTP+transaction sample alone cannot isolate either.
        for key in FIELDS[2:]:
            raw = json.dumps({**clean, key: 1}).encode()
            for _ in range(10):
                check(self.decisions(raw) == (False, False), "isolated busy state admitted")
        return 1 + len(bad) + 10 * len(FIELDS[2:])
