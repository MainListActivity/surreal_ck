#!/usr/bin/env python3
"""Single platform policy for real customer and candidate native packages.

Standalone development/test fixtures may still opt into experimental meeting
features without the customer-collaboration packaging marker. A package's
actual Cargo feature graph, not its label or requested features, is checked.
"""
import argparse
import json
from pathlib import Path

PLATFORMS = ('macos', 'windows', 'linux', 'android')
CUSTOMER = 'customer-collaboration'
MEETING = 'experimental-enterprise-meeting'
ROSTER = 'experimental-native-roster-sfu'
MEDIA = 'experimental-enterprise-media'
FILES = 'experimental-enterprise-files'


def enterprise(platform):
    if platform not in PLATFORMS:
        raise ValueError('unknown client package platform')
    features = [CUSTOMER, MEDIA, FILES]
    if platform == 'macos':
        features.append(MEETING)
    return features


def desktop_candidate(platform):
    if platform not in ('macos', 'windows', 'linux'):
        raise ValueError('unknown desktop candidate platform')
    renderer = {'macos': ['experimental-macos-video'],
                'windows': ['experimental-windows-video'], 'linux': []}[platform]
    return ['desktop', 'github-manual-updates', *enterprise(platform), *renderer]


def desktop_preview(platform):
    if platform == 'macos':
        return desktop_candidate(platform)
    if platform == 'windows':
        return ['desktop', *enterprise(platform), 'experimental-windows-video', 'windows-auto-update']
    raise ValueError('unknown desktop staging platform')


def reject_native_outside_macos(platform, features):
    if platform not in PLATFORMS:
        raise ValueError('unknown client package platform')
    actual = set(features)
    if ROSTER in actual or (platform != 'macos' and MEETING in actual):
        raise ValueError('客户包只允许 macOS 原生会议；非 Mac 必须使用网页版会议')


def validate_actual(platform, features):
    reject_native_outside_macos(platform, features)
    if not set(enterprise(platform)).issubset(features):
        raise ValueError('客户包缺少必要平台功能或客户包构建标记')


def verify_candidate_events(platform, events, root):
    matches = [e for e in events if e.get('reason') == 'compiler-artifact'
               and e.get('target', {}).get('name') == 'surreal-collaboration'
               and e.get('target', {}).get('kind') == ['bin'] and e.get('executable')]
    if len(matches) != 1:
        raise ValueError('候选包必须唯一匹配实际 Cargo 客户端可执行产物')
    event = matches[0]
    if Path(event['target']['src_path']).resolve() != (root / 'native-client/src/main.rs').resolve():
        raise ValueError('候选包不是手写桌面入口')
    if event.get('profile', {}).get('test') or event.get('profile', {}).get('opt_level') != '3':
        raise ValueError('候选包不是 release binary')
    actual = event.get('features', [])
    validate_actual(platform, actual)
    if not set(desktop_candidate(platform)).issubset(actual):
        raise ValueError('候选包缺少平台或更新通道功能')
    return {'platform': platform, 'features': sorted(actual),
            'meeting': 'native' if MEETING in actual else 'web-only'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--platform', choices=PLATFORMS, required=True)
    parser.add_argument('--candidate', action='store_true')
    parser.add_argument('--cargo-events', type=Path)
    args = parser.parse_args()
    if args.cargo_events is not None:
        if not args.candidate:
            parser.error('Cargo event verification requires --candidate')
        events = [json.loads(line) for line in args.cargo_events.read_text(encoding='utf-8').splitlines()]
        print(json.dumps(verify_candidate_events(args.platform, events, Path.cwd()), ensure_ascii=False))
    else:
        print(','.join(desktop_candidate(args.platform) if args.candidate else enterprise(args.platform)))


if __name__ == '__main__':
    main()
