#!/usr/bin/env python3
"""Offline contract tests for NSH v0.11.1 archive installer."""
import hashlib
import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('install_nsh', pathlib.Path(__file__).with_name('install-nsh.py'))
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class _FakeResp:
    def __init__(self, text):
        self._data = text.encode('utf-8')

    def read(self):
        return self._data


class InstallTests(unittest.TestCase):
    def test_all_desktop_hosts_use_pinned_archive_path(self):
        for system, arch in [
            ('macos', 'arm64'),
            ('macos', 'x86_64'),
            ('linux', 'x86_64'),
            ('windows', 'x86_64'),
        ]:
            ext = 'zip' if system == 'windows' else 'tar.gz'
            expected = f'nsh-{system}-{arch}.{ext}'
            with self.subTest(system=system, arch=arch), tempfile.TemporaryDirectory() as tmp, \
                 patch.object(installer, 'download_and_extract') as dl:
                installer.install(pathlib.Path(tmp), system, arch)
                called = [c.args[1] for c in dl.call_args_list]
                self.assertEqual(called[0], expected)
                if system == 'linux':
                    self.assertEqual(called, [expected, 'nsh-web.tar.gz'])
                else:
                    self.assertEqual(called, [expected])

    def test_unpinned_archive_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(RuntimeError, 'Unpinned NSH archive'):
                installer.download_and_extract(pathlib.Path(tmp), 'nsh-unknown.tar.gz')

    def test_checksum_mismatch_fails_closed(self):
        asset = 'nsh-linux-x86_64.tar.gz'
        def fake_retrieve(url, dest):
            pathlib.Path(dest).write_bytes(b'corrupted')
        bad_sha = hashlib.sha256(b'corrupted').hexdigest()
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(installer.urllib.request, 'urlretrieve', side_effect=fake_retrieve), \
             patch.object(installer.urllib.request, 'urlopen', return_value=_FakeResp(f'{bad_sha}  {asset}\n')):
            with self.assertRaisesRegex(RuntimeError, 'checksum mismatch'):
                installer.download_and_extract(pathlib.Path(tmp), asset)

    def test_upstream_sha_mismatch_fails_closed(self):
        asset = 'nsh-web.tar.gz'
        def fake_retrieve(url, dest):
            pathlib.Path(dest).write_bytes(b'fixture')
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(installer.urllib.request, 'urlretrieve', side_effect=fake_retrieve), \
             patch.object(installer.urllib.request, 'urlopen', return_value=_FakeResp('0' * 64 + f'  {asset}\n')):
            with self.assertRaisesRegex(RuntimeError, 'checksum mismatch'):
                installer.download_and_extract(pathlib.Path(tmp), asset)

    def test_expected_sha256_covers_all_supported_archives(self):
        required = {
            'nsh-linux-x86_64.tar.gz',
            'nsh-macos-arm64.tar.gz',
            'nsh-macos-x86_64.tar.gz',
            'nsh-windows-x86_64.zip',
            'nsh-web.tar.gz',
        }
        self.assertTrue(required.issubset(installer.EXPECTED_SHA256.keys()))
        for name, digest in installer.EXPECTED_SHA256.items():
            self.assertEqual(len(digest), 64, f'Invalid sha256 length for {name}')
            self.assertEqual(digest, digest.lower())


if __name__ == '__main__':
    unittest.main()
