"""Check the links served by the public site and keep only verified downloads."""
import os, argparse
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen
from playwright.sync_api import sync_playwright

TAG = "v0.1.4"
REPO = "MainListActivity/surreal_ck"
BASE = f"https://github.com/{REPO}/releases/download/{TAG}/"
DEVICES = {
    "android": ("Linux; Android 14; K", "Linux armv8l", "Jiji-android.apk"),
    "windows": ("Windows NT 10.0; Win64; x64", "Win32", "Jiji-windows-x64.exe"),
    "macos": ("Macintosh; Intel Mac OS X 10_15_7", "MacIntel", "Jiji-macos-universal.dmg"),
    "linux": ("X11; Linux x86_64", "Linux x86_64", "Jiji-linux-x64.tar.gz"),
}


def verify_file(path, record):
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if path.stat().st_size != record["size"] or record["digest"] != "sha256:" + digest:
        raise ValueError("release record mismatch")
    return digest


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--linux-only", action="store_true")
    cli.add_argument("--android-only", action="store_true")
    args = cli.parse_args()
    packages = Path("packages")
    packages.mkdir(exist_ok=True)
    evidence = Path("download-evidence")
    evidence.mkdir(exist_ok=True)
    release=json.loads(Path("public-release.json").read_text(encoding="utf-8-sig"))
    if release["draft"] or release["prerelease"] or release["tag_name"] != TAG:
        raise ValueError("expected a public release")
    records = {asset["name"]: asset for asset in release["assets"]}
    manifest = evidence / "SHA256SUMS.txt"
    with urlopen(BASE+manifest.name, timeout=90) as response:
        manifest.write_bytes(response.read(65536))
    verify_file(manifest, records[manifest.name])
    sums = {name: digest for digest, name in (line.split() for line in manifest.read_text().splitlines())}
    results = {}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome")
        for system, (agent, platform, asset) in DEVICES.items():
            if system not in ([os.environ["TARGET"]] if "TARGET" in os.environ else ["windows","macos"]): continue
            if args.android_only and system != "android":
                continue
            if args.linux_only and system != "linux":
                continue
            page = browser.new_page(user_agent=f"Mozilla/5.0 ({agent}) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
                                    viewport={"width": 390 if system == "android" else 1366, "height": 850}, has_touch=system=="android")
            page.add_init_script(f'Object.defineProperty(navigator,"platform",{{get:()=>"{platform}"}})')
            page.goto("https://www.maplayer.top/zh/#download", wait_until="domcontentloaded", timeout=90000)
            link = page.locator("[data-client-download]")
            link.wait_for(state="visible")
            expected = BASE + asset
            if any(url != expected for url in [link.get_attribute("href"), page.locator(f'[data-platform="{system}"]').get_attribute("href"), records[asset]["browser_download_url"]]):
                raise ValueError("incorrect platform link")
            if page.locator(f'#download a[href="{BASE}SHA256SUMS.txt"]').count() != 1:
                raise ValueError("incorrect checksum link")
            page.locator("#download").screenshot(path=evidence / f"{system}-site.png")
            with page.expect_download(timeout=180000) as target:
                link.click()
            download = target.value
            if download.suggested_filename != asset:
                raise ValueError("filename mismatch")
            dest = packages / asset
            download.save_as(dest)
            digest = verify_file(dest, records[asset])
            if sums[asset] != digest:
                raise ValueError("manifest mismatch")
            results[system] = dict(url=expected, size=dest.stat().st_size, sha256=digest)
            print(system, dest.stat().st_size, digest, flush=True)
            page.close()
        browser.close()
    (packages / "SHA256SUMS.txt").write_text("".join(f"{v['sha256']}  {DEVICES[k][2]}\n" for k,v in results.items()))
    (evidence / "checks.json").write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
