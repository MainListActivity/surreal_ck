#!/usr/bin/env python3
"""Generate Linux release notes and the APT input for clean runtime checks."""
import argparse
import sys


APT_PACKAGES = (
    'libgtk-4-1',
    'libgraphene-1.0-0',
    'libcairo-script-interpreter2',
    'liblzo2-2',
)


def notes(arch):
    return f"""## 吉吉 Linux 安装与启动

官方 Linux 包支持 Debian 13 和 Ubuntu 24.04 LTS 的 x86_64（amd64）图形桌面。
此包架构为 `{arch}`。请在图形会话的终端中运行以下命令。

```sh
sudo apt-get update
sudo apt-get install {' '.join(APT_PACKAGES)}
```

APT 会一并安装 GTK 所需的 GLib、Pango、HarfBuzz、Cairo 等传递依赖。
通话或屏幕共享还需 `sudo apt-get install ffmpeg`，以提供 `ffmpeg` 和 `ffplay`。

核对下载包的 SHA-256 后，解包并启动。

```sh
tar -xzf SurrealCK-linux-{arch}.tar.gz
cd 'Surreal Collaboration'
./check-runtime.sh
./SurrealCollaboration
```

- 遇到退出码 127 或 `*.so` 缺失，先运行 `./check-runtime.sh` 查看缺项，再执行上面的 APT 命令。
- 若提示无法打开显示，请从已登录的本地图形桌面启动。
- 若中文显示为方框，可安装 `fonts-noto-cjk`。
- 若安全更新页提示无法连接，请检查网络、DNS 或代理设置，再点「重新检查更新」。通过签名策略验证后才能进入协作空间。
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('packages')
    render = commands.add_parser('notes')
    render.add_argument('arch', choices=('x86_64', 'aarch64'))
    args = parser.parse_args()
    if args.command == 'packages':
        print(' '.join(APT_PACKAGES))
    else:
        sys.stdout.buffer.write(notes(args.arch).encode('utf-8'))


if __name__ == '__main__':
    main()
