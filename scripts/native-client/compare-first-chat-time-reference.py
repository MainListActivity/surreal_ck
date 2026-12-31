#!/usr/bin/env python3
"""Strict full-frame proof of precisely the intended time display changes."""
from collections import deque
import hashlib
import json
from pathlib import Path
import shutil
import sys

from PIL import Image, ImageChops

NAMES = tuple(
    f'{surface}-base{active}.png'
    for surface in ('home', 'assistant', 'menu', 'file')
    for active in ('', '-active')
)


def rgb(path):
    image = Image.open(path).convert('RGB')
    assert image.size == (360, 822), path
    return image


def digest(image):
    return hashlib.sha256(image.tobytes()).hexdigest()


def measure(first, second):
    delta = ImageChops.difference(first, second)
    mask = bytes(int(a != b) for a, b in zip(first.getdata(), second.getdata()))
    width, height = first.size
    remaining = {i for i, value in enumerate(mask) if value}
    components = []
    while remaining:
        seed = min(remaining)
        remaining.remove(seed)
        queue = deque([seed])
        x = seed % width
        y = seed // width
        left = right = x
        top = bottom = y
        count = 0
        while queue:
            cell = queue.popleft()
            x, y = cell % width, cell // width
            left, right = min(left, x), max(right, x)
            top, bottom = min(top, y), max(bottom, y)
            count += 1
            for candidate in (
                cell - 1 if x > 0 else -1,
                cell + 1 if x + 1 < width else -1,
                cell - width if y > 0 else -1,
                cell + width if y + 1 < height else -1,
            ):
                if candidate in remaining:
                    remaining.remove(candidate)
                    queue.append(candidate)
        components.append({'pixels': count, 'bbox': [left, top, right + 1, bottom + 1]})
    return {
        'firstRGB': digest(first),
        'secondRGB': digest(second),
        'changedPixels': sum(mask),
        'bbox': delta.getbbox(),
        'differenceMaskSHA256': hashlib.sha256(mask).hexdigest(),
        'components': components,
    }


def main():
    current, expected = map(Path, sys.argv[1:])
    root = Path('views')
    historical = root / 'historical-reference'
    historical.mkdir()
    for name in NAMES:
        shutil.copy2(root / name, historical / name)
    shutil.copy2(historical / 'home-base.png', root / 'historical-home-base.png')
    shutil.copytree(current, root / 'current-reference')
    shutil.copytree(expected, root / 'independent-time-reference')
    comparison = {}
    for name in NAMES:
        old, intent, actual = (rgb(directory / name) for directory in (historical, expected, current))
        comparison[name] = {
            'historicalToIndependent': measure(old, intent),
            'historicalToCandidate': measure(old, actual),
            'independentToCandidate': measure(intent, actual),
            'originalPNGSHA256': {
                key: hashlib.sha256((directory / name).read_bytes()).hexdigest()
                for key, directory in (('historical', historical), ('independent', expected), ('candidate', current))
            },
        }
    report = {'basis': 'original pinned 405e; independent pinned 405e with only two verified display changes; fresh candidate from original base mode', 'frames': comparison}
    (root / 'strict-reference-deltas.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    for name, row in comparison.items():
        for basis, delta in row.items():
            # Full connected-component breakdown stays in the original
            # artifact. Log all full-frame counts, bounds and digests.
            print('REFERENCE_DELTA', name, basis,
                  json.dumps({k: v for k, v in delta.items() if k != 'components'}, ensure_ascii=False), flush=True)
    # Preserve the exact previously witnessed home copy/filter/empty-state
    # change of #1446, independent of the time-only derived baseline.
    home = comparison['home-base.png']['historicalToCandidate']
    assert home['firstRGB'] == '65c71c96749ef6a038eebaa06a3c55398f1962a55f18fa26b483952d8fd62022'
    assert home['secondRGB'] == 'e3cbb1aa0ef954c2f1fc8abd3a97a777572e0c3a7a6f924873ee95bdba378e64'
    assert home['changedPixels'] == 8704 and home['bbox'] == (19, 100, 337, 391)
    assert home['differenceMaskSHA256'] == '38b9affd354db8639a111fd598c9c628d65f9e74fd985cd64c334fd8fcf063e1'
    # The independent time-only change must leave both unrelated home
    # frames exactly unchanged, and the real current active home stays zero.
    for name in ('home-base.png', 'home-base-active.png'):
        assert comparison[name]['historicalToIndependent']['changedPixels'] == 0, name
    assert comparison['home-base-active.png']['historicalToCandidate']['changedPixels'] == 0
    # All other surfaces are required to match the independently derived
    # intended historical renderer on EVERY pixel. No accepted count, region,
    # tolerance, mask-out or candidate self-comparison is used.
    others = tuple(name for name in NAMES if not name.startswith('home-'))
    for name in others:
        assert comparison[name]['independentToCandidate']['changedPixels'] == 0, (name, comparison[name]['independentToCandidate'])
    # Original pinned QA close/saved assertions still compare whole frames
    # with zero tolerance, to the exact independently proven expectation.
    shutil.copy2(current / 'home-base.png', root / 'home-base.png')
    for name in others:
        shutil.copy2(expected / name, root / name)
    print('FULL_INDEPENDENT_REFERENCE: both historical home checks exact, six whole-frame independently rendered references equal candidate', flush=True)


if __name__ == '__main__':
    main()
