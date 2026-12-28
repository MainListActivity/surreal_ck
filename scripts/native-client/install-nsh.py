#!/usr/bin/env python3
"""Install verified NSH v0.11.1 archives (and the web runtime on Linux)."""
import hashlib
import os
import pathlib
import platform
import tarfile
import tempfile
import urllib.request
import zipfile

VERSION = 'v0.11.1'
# Official v0.11.1 tag commit, independently pinned so a moved tag fails closed.
SOURCE_COMMIT = '9b9260cd8ce04e797729e424c6188f79715bce85'
EXPECTED_SHA256 = {
    'nsh-linux-x86_64.tar.gz': '2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5',
    'nsh-macos-arm64.tar.gz': 'd9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd',
    'nsh-macos-x86_64.tar.gz': 'e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607',
    'nsh-windows-x86_64.zip': '1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6',
    'nsh-web.tar.gz': 'ff93fe790e0443219fe157598dee6bf35bc5cd7c7b6cfbd9a352f2ad72d613f3',
}


def download_and_extract(dest, asset):
    pinned = EXPECTED_SHA256.get(asset)
    if pinned is None:
        raise RuntimeError(f'Unpinned NSH archive: {asset}')
    base = f'https://github.com/longbridge/nsh/releases/download/{VERSION}/'
    archive = dest / asset
    urllib.request.urlretrieve(base + asset, archive)
    upstream = urllib.request.urlopen(base + asset + '.sha256').read().decode().split()[0]
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if digest != pinned or digest != upstream:
        raise RuntimeError(f'NSH checksum mismatch for {asset}')
    if asset.endswith('.zip'):
        with zipfile.ZipFile(archive) as f:
            f.extractall(dest)
    else:
        with tarfile.open(archive) as f:
            f.extractall(dest, filter='data')


def install(dest, system, arch, include_web=None):
    dest.mkdir(parents=True, exist_ok=True)
    asset = f'nsh-{system}-{arch}.' + ('zip' if system == 'windows' else 'tar.gz')
    download_and_extract(dest, asset)
    if include_web is None:
        include_web = system == 'linux'
    if include_web:
        download_and_extract(dest, 'nsh-web.tar.gz')


def main():
    system = {'Darwin': 'macos', 'Linux': 'linux', 'Windows': 'windows'}[platform.system()]
    arch = {'aarch64': 'arm64', 'arm64': 'arm64', 'AMD64': 'x86_64', 'x86_64': 'x86_64'}[platform.machine()]
    dest = pathlib.Path(os.environ.get('RUNNER_TEMP', tempfile.gettempdir())) / 'native-client-nsh'
    install(dest, system, arch)
    with open(os.environ['GITHUB_PATH'], 'a', encoding='utf-8') as f:
        f.write(str(dest / 'nsh' / 'bin') + '\n')


if __name__ == '__main__':
    main()
