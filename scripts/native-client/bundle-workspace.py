"""Bundle the real collaboration executable for the manual update channel."""
import json
import plistlib
import shutil
import sys
from pathlib import Path

client = Path(__file__).resolve().parents[2] / "native-client"
sys.path.insert(0, str(client / "scripts"))
import brand_icon


def bundle(binary: Path, dest: Path):
    config = json.loads((client / "nsh.json").read_text(encoding="utf-8"))
    brand_icon.verify()
    contents = dest / "Contents"
    executable = "surreal-collaboration"
    (contents / "MacOS").mkdir(parents=True)
    (contents / "Resources").mkdir()
    shutil.copy2(binary, contents / "MacOS" / executable)
    brand_icon.install_app_icon(contents / "Resources/AppIcon.icns")
    metadata = dict(CFBundleExecutable=executable, CFBundleIdentifier=config["id"],
                    CFBundleName="吉吉", CFBundleDisplayName="吉吉",
                    CFBundlePackageType="APPL", CFBundleIconFile="AppIcon.icns",
                    CFBundleShortVersionString=config["version"], CFBundleVersion=str(config["build"]),
                    NSCameraUsageDescription="视频通话需要使用摄像头",
                    NSMicrophoneUsageDescription="语音和视频通话需要使用麦克风",
                    NSHighResolutionCapable=True)
    (contents / "Info.plist").write_bytes(plistlib.dumps(metadata))


if __name__ == "__main__":
    bundle(Path(sys.argv[1]), Path(sys.argv[2]))
