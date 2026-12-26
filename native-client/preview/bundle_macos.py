"""将已构建的本地预览放进新的 macOS .app；不签名、不安装、不覆盖正式版。"""
import argparse
import json
import plistlib
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'scripts'))
import brand_icon


def bundle(binary: Path, dest: Path):
    if not binary.is_file() or dest.suffix != '.app':
        raise ValueError('需要已编译的 jiji-preview 和新的 .app 路径')
    config = json.loads((HERE / 'nsh.json').read_text(encoding='utf-8'))
    brand_icon.verify()
    dest.mkdir(exist_ok=False)
    contents = dest / 'Contents'
    (contents / 'MacOS').mkdir(parents=True)
    shutil.copy2(binary, contents / 'MacOS/jiji-preview')
    brand_icon.install_app_icon(contents / 'Resources/AppIcon.icns')
    metadata = dict(CFBundleExecutable='jiji-preview', CFBundleIdentifier=config['id'],
                    CFBundleName='吉吉预览', CFBundleDisplayName='吉吉预览',
                    CFBundlePackageType='APPL', CFBundleIconFile='AppIcon.icns',
                    CFBundleShortVersionString=config['version'], CFBundleVersion=str(config['build']),
                    NSHighResolutionCapable=True)
    (contents / 'Info.plist').write_bytes(plistlib.dumps(metadata))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('dest', type=Path)
    args = parser.parse_args()
    bundle(args.binary, args.dest)
