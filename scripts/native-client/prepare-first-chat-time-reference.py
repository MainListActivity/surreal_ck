#!/usr/bin/env python3
"""Independently derive the intended first-chat time-only visual reference.

Runs only in the disposable, pinned historical checkout after its untouched
original frames have been captured. The original lock and original business
fixture remain intact. The independently rendered expectation does not use any
candidate code, pixels or formatter. Unknown fixture data or OS timezone fails.
"""
import argparse
import hashlib
from pathlib import Path
import subprocess

BASE = '405e978a37d1663140df687cc464b6d00384f8b4'
BLOBS = {
    'native-client/src/first_screen.rs': '31200631810b84487ac23e693e13947cf54640a7',
    'native-client/src/collaboration_files/confirmed.rs': '6a1b5361f5d8c4d5866a727f7313521edc7db2fa',
    'native-client/src/identity_ui/enterprise_chat/message_screen.rs': 'a67b05fe855bd69e62c8d1520dc104fa8c61dcdd',
    'native-client/Cargo.lock': '42aae669c462cfeb92cfd9e2350be5848706b775',
}


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()


def replace(root, name, before, after):
    path = root / name
    raw = path.read_text(encoding='utf-8')
    assert raw.count(before) == 1, ('known frozen reference anchor differs', name)
    changed = raw.replace(before, after)
    assert changed.replace(after, before) == raw, ('non-visual source changed', name)
    path.write_text(changed, encoding='utf-8')
    print('independent-intended-source:', name, hashlib.sha256(changed.encode()).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('historical', type=Path)
    root = parser.parse_args().historical.resolve()
    assert root != Path.cwd().resolve()
    assert git(root, 'rev-parse', 'HEAD') == BASE
    assert not git(root, 'status', '--porcelain')
    for name, sha in BLOBS.items():
        assert git(root, 'hash-object', name) == sha, name
        print('historical-source:', name, sha)

    # The original pinned QA host clears environment; it reads the actual
    # disposable runner's local timezone. Prove that UTC is its OS zone,
    # not merely a coincidental current offset (e.g. winter in London).
    zone = subprocess.check_output(['timedatectl', 'show', '--property=Timezone', '--value'], text=True).strip()
    assert zone in ('UTC', 'Etc/UTC'), zone
    for stamp, wanted in [
        ('1970-01-01 00:00:01Z', '1970-01-01 00:00:01 +0000'),
        ('2026-07-01 12:00:00Z', '2026-07-01 12:00:00 +0000'),
    ]:
        value = subprocess.check_output(['date', '-d', stamp, '+%Y-%m-%d %H:%M:%S %z'], text=True).strip()
        assert value == wanted, (zone, stamp, value)
        print('independent-reference-os-zone:', zone, stamp, value)

    # In this proven UTC test machine, the old genuine time-label formatter
    # already computes the correct hours/minutes. Remove only its zone suffix.
    replace(
        root, 'native-client/src/first_screen.rs',
        'format!("{:02}:{:02} UTC", (minute / 60) % 24, minute % 60)',
        'format!("{:02}:{:02}", (minute / 60) % 24, minute % 60)',
    )
    # The fixed historical file-index fixture derives each confirmed instant
    # from actual synthetic sequence 1 or 2 at the Unix epoch. Independently
    # calculate its UTC day and HH:mm; fail on an unexpected historical input.
    # The original row and every original control stay exactly the same.
    old = '''                    text(move || row.get().size_label())
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(rgb(0x888c96)),
                ),'''
    new = old.removesuffix(',') + '''
                .child(
                    text(move || {
                        let elapsed = row.get().at.duration_since(std::time::UNIX_EPOCH)
                            .expect("historical fixture instant precedes epoch");
                        assert!(matches!(elapsed.as_secs(), 1 | 2) && elapsed.subsec_nanos() == 0);
                        let day = elapsed.as_secs() / 86400;
                        assert_eq!(day, 0, "historical fixture date must be epoch day");
                        let hour = (elapsed.as_secs() % 86400) / 3600;
                        let minute = (elapsed.as_secs() % 3600) / 60;
                        format!("确认时间 · 1970-01-{:02} {hour:02}:{minute:02}", day + 1)
                    })
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(0x888c96)),
                ),'''
    replace(root, 'native-client/src/collaboration_files/confirmed.rs', old, new)
    assert set(git(root, 'diff', '--name-only').splitlines()) == {
        'native-client/src/first_screen.rs', 'native-client/src/collaboration_files/confirmed.rs'
    }
    for name in ['native-client/Cargo.lock', 'native-client/src/identity_ui/enterprise_chat/message_screen.rs']:
        assert git(root, 'hash-object', name) == BLOBS[name]
    print('independent reference: only the two intended presentation changes; historical fixture and lock untouched')


if __name__ == '__main__':
    main()
