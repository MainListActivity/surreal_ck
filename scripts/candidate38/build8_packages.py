"""Frozen package references for the build-4 to build-8 installed-client review.

The candidate is packaged first. Only independently confirmed run IDs and
package SHA-256s are filled afterwards. Empty references fail before download.
"""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERSION, BUILD = "0.1.5", 8
ASSETS = {
    "linux": "Jiji-linux-x64.tar.gz",
    "windows": "Jiji-windows-x64.exe",
    "macos": "Jiji-macos-universal.dmg",
    "android": "Jiji-android.apk",
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def frozen(path=HERE / "build8-packages.json"):
    data = json.loads(path.read_text(encoding="utf-8"))
    require(data.get("version") == VERSION and data.get("build") == BUILD, "build 8 required")
    require(re.fullmatch(r"[0-9a-f]{40}", data.get("candidate_sha") or ""), "candidate SHA not frozen")
    for key in ("desktop_run", "android_run"):
        value = data.get(key)
        require(type(value) is int and value > 0, f"{key} not filled")
    require(data["desktop_run"] not in (52872226339, 52928039814, 53015063259, 53102180628), "wrong desktop baseline/candidate")
    require(data["android_run"] not in (52872273356, 52928040771, 53011536127, 53102274824), "wrong Android baseline/candidate")
    for platform in ASSETS:
        require(re.fullmatch(r"[0-9a-f]{64}", data.get("sha256", {}).get(platform) or ""), f"{platform} SHA-256 not filled")
    return data


def validate(platform, packages, data):
    asset = packages / ASSETS[platform]
    with asset.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    require(actual == data["sha256"][platform], f"{platform} candidate digest mismatch")
    if platform != "android":
        meta = json.loads((packages / "candidate.json").read_text(encoding="utf-8"))
        require(meta == {"version": VERSION, "build": BUILD, "commit": data["candidate_sha"], "platform": platform},
                f"{platform} candidate provenance mismatch")
    print("Frozen package verified", platform, VERSION, BUILD, actual, flush=True)


def record(platform, packages):
    require(platform != "android", "desktop metadata only")
    cfg = json.loads((HERE.parents[1] / "native-client/nsh.json").read_text(encoding="utf-8"))
    sha = os.environ["GITHUB_SHA"]
    require(cfg.get("version") == VERSION and cfg.get("build") == BUILD, "wrong packaging version/build")
    require(re.fullmatch(r"[0-9a-f]{40}", sha), "missing candidate commit")
    (packages / "candidate.json").write_text(json.dumps({
        "version": VERSION, "build": BUILD, "commit": sha, "platform": platform
    }, sort_keys=True) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--outputs", type=Path)
    modes.add_argument("--verify", choices=ASSETS)
    modes.add_argument("--record-build", choices=ASSETS)
    parser.add_argument("--packages", type=Path)
    args = parser.parse_args()
    if args.record_build:
        record(args.record_build, args.packages)
        return
    data = frozen()
    if args.outputs:
        with args.outputs.open("a", encoding="utf-8") as out:
            for key in ("desktop_run", "android_run"):
                out.write(f"{key}={data[key]}\n")
    else:
        validate(args.verify, args.packages, data)


if __name__ == "__main__":
    main()
