#!/usr/bin/env python3
"""吉吉品牌与 App 图标的唯一来源。

几何、配色和背景只来自 web/src/collaboration/Cat.svelte 的既有 SVG 路径；不重绘、不使用生成式近似。
预览与正式 macOS 打包器都通过 install_app_icon() 安装同一个已锁定的 AppIcon.icns，
并在复制前后校验源 hash 与资源内容；若会回退到旧 assets/icon.icns 则失败。

用法：
  python native-client/scripts/brand_icon.py generate   # 重新导出 SVG 并用 rsvg-convert 栅格化、写 icns 与 lock
  python native-client/scripts/brand_icon.py verify     # 只校验已提交的源与产物（不需要栅格化器）
  python native-client/scripts/brand_icon.py verify-bundle <吉吉.app>
"""
import hashlib
import json
import re
import shutil
import struct
import tempfile
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
ICON_VERSION = 3
CANVAS = 1024
# 1024 画布保留原型的透明留白，不二次缩小。
PADDING = 0
RASTERIZER = ('rsvg-convert', 'rsvg-convert version 2.60.0')
# iconutil 对 .iconset 产出的图标条目（类型, 像素边长）。
ICNS_ENTRIES = (('ic04', 16), ('ic11', 32), ('ic05', 32), ('ic12', 64), ('ic07', 128),
                ('ic13', 256), ('ic08', 256), ('ic14', 512), ('ic09', 512), ('ic10', 1024))
LEGACY_ICONS = ('assets/icon.icns',)
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'


class IconError(ValueError):
    """图标源、产物或安装资源不符合锁定品牌。"""


def paths(root=ROOT):
    return dict(logo=root / 'web/src/collaboration/Cat.svelte',
                brand_svg=root / 'native-client/assets/brand.svg',
                app_icon_svg=root / 'native-client/assets/app-icon/AppIcon.svg',
                icns=root / 'native-client/assets/app-icon/AppIcon.icns',
                lock=root / 'native-client/assets/app-icon/app-icon.lock.json')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def logo_paths(source):
    match = re.search(r'<svg\b([^>]*)>(.*?)</svg>', source, re.S)
    if not match or 'viewBox="0 0 48 48"' not in match[1]:
        raise IconError('Cat.svelte 缺少 48×48 品牌图')
    markup = match[2].strip()
    try:
        tree = ET.fromstring(f'<svg>{markup}</svg>')
    except ET.ParseError as exc:
        raise IconError('品牌图必须为静态 SVG') from exc
    if tree.find('g[@class="eyes"]') is None or len(tree.findall('path')) != 2:
        raise IconError('品牌图缺少黑猫轮廓、眼睛或微笑')
    return [markup]


def brand_svg(source, size=256):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
            'viewBox="0 0 48 48" fill="none">' + logo_paths(source)[0] + '</svg>\n')


def app_icon_svg(source):
    return brand_svg(source, CANVAS)


def desktop_icons(images):
    """复用 ICNS 的同一批 PNG，避免各平台单独绘制造成偏差。"""
    sizes = {png_size(data)[0]: data for _, data in images}
    keys = sorted(size for size in sizes if size <= 256)
    directory = struct.pack('<HHH', 0, 1, len(keys))
    pixels = b''
    for size in keys:
        side = size % 256
        directory += struct.pack('<BBBBHHII', side, side, 0, 0, 1, 32,
                                 len(sizes[size]), 6 + 16 * len(keys) + len(pixels))
        pixels += sizes[size]
    return {'AppIcon.ico': directory + pixels, 'AppIcon.png': sizes[512]}


def mac_entries(images):
    """macOS 把普通 16/32 像素 PNG 解成噪点。用系统编码器生成这两项的 ARGB 数据。"""
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / 'AppIcon.iconset'
        folder.mkdir()
        names = ('16', '16@2x', '32', '32@2x', '128', '128@2x', '256', '256@2x', '512', '512@2x')
        for name, (_, data) in zip(names, images):
            (folder / f'icon_{name.split("@")[0]}x{name}.png').write_bytes(data)
        subprocess.run(['iconutil', '-c', 'icns', str(folder)], check=True)
        encoded = dict(parse_icns(folder.with_suffix('.icns').read_bytes()))
    return [(k, encoded[k] if k in ('ic04', 'ic05') else data) for k, data in images]


def build_icns(images):
    """images: [(type, image_bytes)] -> 有效 .icns（大端长度）。"""
    body = b''
    for kind, data in images:
        if len(kind) != 4 or not data.startswith(b"ARGB" if kind in ("ic04", "ic05") else PNG_SIGNATURE):
            raise IconError('icns 条目必须是 匹配类型的 ARGB 或 PNG')
        body += kind.encode('ascii') + struct.pack('>I', len(data) + 8) + data
    return b'icns' + struct.pack('>I', len(body) + 8) + body


def png_size(data):
    if not data.startswith(PNG_SIGNATURE) or data[12:16] != b'IHDR':
        raise IconError('icns 条目不是 PNG')
    return struct.unpack('>II', data[16:24])


def parse_icns(data):
    if len(data) < 8 or data[:4] != b'icns' or struct.unpack('>I', data[4:8])[0] != len(data):
        raise IconError('不是完整的 icns 文件')
    entries, offset = [], 8
    while offset < len(data):
        if offset + 8 > len(data):
            raise IconError('icns 条目头被截断')
        kind = data[offset:offset + 4].decode('ascii', 'replace')
        length = struct.unpack('>I', data[offset + 4:offset + 8])[0]
        if length < 8 or offset + length > len(data):
            raise IconError('icns 条目长度无效')
        entries.append((kind, data[offset + 8:offset + length]))
        offset += length
    return entries


def check_icns(data):
    entries = parse_icns(data)
    if [kind for kind, _ in entries] != [kind for kind, _ in ICNS_ENTRIES]:
        raise IconError('icns 条目集合与锁定规格不一致')
    for (kind, png), (_, size) in zip(entries, ICNS_ENTRIES):
        if kind in ('ic04', 'ic05'):
            if not png.startswith(b'ARGB') or len(png) <= 4:
                raise IconError('小图标必须使用系统 ARGB 编码')
        elif png_size(png) != (size, size):
            raise IconError(f'icns 条目 {kind} 尺寸不是 {size}x{size}')
    return {kind: dict(size=size, sha256=sha256(png)) for (kind, png), (_, size) in zip(entries, ICNS_ENTRIES)}


def rasterize(svg_path, size):
    tool = RASTERIZER[0]
    if subprocess.check_output([tool, '--version'], text=True).strip() != RASTERIZER[1]:
        raise IconError('需要 rsvg-convert 2.60.0')
    return subprocess.check_output([tool, '-w', str(size), '-h', str(size), str(svg_path)])


def legacy_hashes(root=ROOT):
    return {rel: sha256((root / rel).read_bytes()) for rel in LEGACY_ICONS if (root / rel).is_file()}


def generate(root=ROOT):
    p = paths(root)
    source = p['logo'].read_text(encoding='utf-8')
    p['brand_svg'].write_text(brand_svg(source), encoding='utf-8')
    p['app_icon_svg'].parent.mkdir(parents=True, exist_ok=True)
    p['app_icon_svg'].write_text(app_icon_svg(source), encoding='utf-8')
    images = [(kind, rasterize(p['app_icon_svg'], size)) for kind, size in ICNS_ENTRIES]
    icns = build_icns(mac_entries(images))
    if sha256(icns) in legacy_hashes(root).values():
        raise IconError('生成结果与旧 icon.icns 相同，拒绝')
    p['icns'].write_bytes(icns)
    for name, data in desktop_icons(images).items():
        (p['icns'].parent / name).write_bytes(data)
    lock = dict(schema=1, icon_version=ICON_VERSION,
                source='web/src/collaboration/Cat.svelte',
                logo_paths_sha256=sha256('\n'.join(logo_paths(source)).encode()),
                brand_svg_sha256=sha256(p['brand_svg'].read_bytes()),
                app_icon_svg_sha256=sha256(p['app_icon_svg'].read_bytes()),
                canvas=CANVAS, padding=PADDING, background='transparent', foreground='#19191b', accent='#ffda39',
                rasterizer=RASTERIZER[1],
                icns='native-client/assets/app-icon/AppIcon.icns', icns_sha256=sha256(icns),
                desktop_sha256={k: sha256(v) for k, v in desktop_icons(images).items()},
                icns_entries=check_icns(icns), rejected_legacy=legacy_hashes(root))
    p['lock'].write_text(json.dumps(lock, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    return lock


def verify(root=ROOT):
    """不需要栅格化器：从 Cat.svelte 重新推导 SVG 并核对锁定 hash 与 icns 内容。"""
    p = paths(root)
    try:
        lock = json.loads(p['lock'].read_text(encoding='utf-8'))
        source = p['logo'].read_text(encoding='utf-8')
        icns = p['icns'].read_bytes()
        committed_brand, committed_icon = p['brand_svg'].read_text(encoding='utf-8'), p['app_icon_svg'].read_text(encoding='utf-8')
    except (OSError, ValueError) as error:
        raise IconError(f'缺少已锁定图标源或产物：{error}') from None
    if lock.get('icon_version') != ICON_VERSION:
        raise IconError('图标锁版本不匹配')
    if sha256('\n'.join(logo_paths(source)).encode()) != lock['logo_paths_sha256']:
        raise IconError('Cat.svelte 品牌路径已改变；需重新运行 brand_icon.py generate 并审核')
    if committed_brand != brand_svg(source) or sha256(committed_brand.encode()) != lock['brand_svg_sha256']:
        raise IconError('brand.svg 与 Cat.svelte 推导结果或锁不一致')
    if committed_icon != app_icon_svg(source) or sha256(committed_icon.encode()) != lock['app_icon_svg_sha256']:
        raise IconError('AppIcon.svg 与 Cat.svelte 推导结果或锁不一致')
    digest = sha256(icns)
    if digest in legacy_hashes(root).values() or digest in lock.get('rejected_legacy', {}).values():
        raise IconError('AppIcon.icns 是旧 assets/icon.icns，拒绝回退')
    if digest != lock['icns_sha256'] or check_icns(icns) != lock['icns_entries']:
        raise IconError('AppIcon.icns 与锁定 hash/条目不一致')
    for name in ("AppIcon.ico", "AppIcon.png"):
        path = p['icns'].parent / name
        if not path.is_file() or sha256(path.read_bytes()) != lock['desktop_sha256'][name]:
            raise IconError(f'{name} 与锁定图标不一致')
    return dict(icon_version=ICON_VERSION, source=lock['source'], logo_paths_sha256=lock['logo_paths_sha256'],
                app_icon_svg_sha256=lock['app_icon_svg_sha256'], icns_sha256=digest,
                icns=lock['icns'], rasterizer=lock['rasterizer'])


def check_installed(dest, evidence, root=ROOT):
    data = Path(dest).read_bytes()
    digest = sha256(data)
    if digest in legacy_hashes(root).values():
        raise IconError('包内 AppIcon.icns 是旧 assets/icon.icns')
    if digest != evidence['icns_sha256']:
        raise IconError('包内 AppIcon.icns 与锁定品牌图标不一致')
    check_icns(data)


def install_app_icon(dest, root=ROOT, source=None):
    """唯一的打包入口：校验后复制锁定 icns；source 只用于测试注入错误资源。"""
    evidence = verify(root)
    src = Path(source) if source is not None else paths(root)['icns']
    if any(src.resolve() == (root / rel).resolve() for rel in LEGACY_ICONS):
        raise IconError('拒绝把旧 assets/icon.icns 作为 App 图标')
    if sha256(src.read_bytes()) != evidence['icns_sha256']:
        raise IconError('待安装图标与锁定品牌图标不一致')
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)
    check_installed(dest, evidence, root)
    return evidence


def main(argv):
    if argv[:1] == ['generate']:
        print(json.dumps(generate(), indent=2, ensure_ascii=False))
    elif argv[:1] == ['verify']:
        print(json.dumps(verify(), indent=2))
    elif argv[:1] == ['verify-bundle'] and len(argv) == 2:
        evidence = verify()
        check_installed(Path(argv[1]) / 'Contents/Resources/AppIcon.icns', evidence)
        print(json.dumps(evidence | {'bundle': 'verified'}))
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except IconError as error:
        raise SystemExit(f'图标校验失败：{error}')
