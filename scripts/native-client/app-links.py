"""Bind the public Android signing certificate. Never read the signing key."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import urllib.request

SITE = Path(__file__).resolve().parents[2] / "web/public/.well-known/assetlinks.json"
DOMAIN = "https://l.maplayer.top/.well-known/assetlinks.json"


def statement(digest):
    if not re.fullmatch(r"(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}|[0-9a-fA-F]{64}", digest):
        raise ValueError("Expected one SHA-256 certificate fingerprint")
    fingerprint = bytes.fromhex(digest.replace(":", "")).hex(":").upper()
    return [{"relation": ["delegate_permission/common.handle_all_urls"],
             "target": {"namespace": "android_app", "package_name": "top.maplayer.collaboration",
                        "sha256_cert_fingerprints": [fingerprint]}}]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--write-fingerprint")
    mode.add_argument("--verify-apk", type=Path)
    parser.add_argument("--apksigner", default="apksigner")
    parser.add_argument("--live", action="store_true")
    args = parser.parse_args()
    if args.write_fingerprint:
        SITE.write_text(json.dumps(statement(args.write_fingerprint), indent=2) + "\n")
    else:
        result = subprocess.check_output([args.apksigner, "verify", "--print-certs", str(args.verify_apk)], text=True)
        digests = re.findall(r"^Signer #\d+ certificate SHA-256 digest: (\w+)$", result, re.M)
        if len(digests) != 1:
            parser.error("Expected a single signing certificate")
        expected = statement(digests[0])
        if json.loads(SITE.read_text()) != expected:
            parser.error("APK signing certificate differs from public binding")
        if args.live:
            with urllib.request.build_opener(NoRedirect).open(DOMAIN, timeout=30) as response:
                if response.status != 200 or response.headers.get_content_type() != "application/json" or json.load(response) != expected:
                    parser.error("Published association mismatch")
        print("Android certificate binding OK")
