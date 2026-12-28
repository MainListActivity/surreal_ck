"""Check the completeness and provenance of two dedicated GUI test runs."""
import argparse
import hashlib
import json
from pathlib import Path
import re

PAGES = ("01-open", "03-workspace", "04-exchange", "04-peer-confirmed",
         "05-通讯录", "06-会议", "07-文件", "08-设置", "09-消息", "10-logout", "11-reopen")


def check(root, role, nonce, sha256):
    data = json.loads((root / "result.json").read_text())
    if not re.fullmatch("[23456789]{8}", nonce) or not re.fullmatch("[0-9a-f]{64}", sha256):
        raise ValueError("invalid run identity")
    if (data["nonce"], data["role"], data["sha256"], data["stage"]) != (
        nonce, role, sha256, "pending-peer-and-visual-review"
    ) or data["platform"] not in ("windows", "macos", "linux"):
        raise ValueError("mismatched package, round, peer or incomplete run")
    for name in PAGES:
        image = (root / (name + ".png")).read_bytes()
        if not image.startswith(b"\x89PNG\r\n\x1a\n") or hashlib.sha256(image).hexdigest() != data["screens"][name]:
            raise ValueError("missing or modified evidence")
    if len({data["screens"][name] for name in PAGES[4:9]}) < 5:
        raise ValueError("repeated page capture")
    return data["platform"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("nonce")
    for role in "ab":
        parser.add_argument(role, type=Path)
        parser.add_argument("sha_" + role)
    args = parser.parse_args()
    print(check(args.a, "a", args.nonce, args.sha_a), check(args.b, "b", args.nonce, args.sha_b))
    print("Paired evidence complete. Inspect both screenshot sets before approval.")
