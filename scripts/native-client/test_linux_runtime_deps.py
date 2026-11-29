#!/usr/bin/env python3
"""Offline tests for the Linux runtime dependency manifest, parser and preflight."""
from __future__ import annotations

import importlib.util
import pathlib
import struct
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    'linux_runtime_deps', HERE / 'check-linux-runtime-deps.py'
)
deps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deps)


def build_elf(needed: list[str]) -> bytes:
    """Minimal 64-bit little endian ELF carrying DT_NEEDED entries."""
    names = ['', '.shstrtab', '.dynstr', '.dynamic']
    shstrtab = b'\0'.join(name.encode() for name in names) + b'\0'
    shstr_offsets = {}
    cursor = 0
    for name in names:
        shstr_offsets[name] = cursor
        cursor += len(name) + 1
    dynstr = b'\0'
    needed_offsets = []
    for name in needed:
        needed_offsets.append(len(dynstr))
        dynstr += name.encode() + b'\0'
    dynamic = b''
    for offset in needed_offsets:
        dynamic += struct.pack('<QQ', 1, offset)
    dynamic += struct.pack('<QQ', 0, 0)

    header_size = 64
    section_size = 64
    offset = header_size
    shstr_offset = offset
    offset += len(shstrtab)
    dynstr_offset = offset
    offset += len(dynstr)
    dynamic_offset = offset
    offset += len(dynamic)
    offset = (offset + 7) & ~7
    section_offset = offset

    header = bytearray(header_size)
    header[0:4] = b'\x7fELF'
    header[4] = 2  # ELFCLASS64
    header[5] = 1  # little endian
    header[6] = 1  # version
    struct.pack_into('<HH', header, 16, 2, 62)  # e_type=ET_EXEC, e_machine=x86-64
    struct.pack_into('<Q', header, 40, section_offset)  # e_shoff
    struct.pack_into('<HHH', header, 58, section_size, 4, 1)  # e_shentsize, e_shnum, e_shstrndx

    def section(name: str, kind: int, content_offset: int, size: int) -> bytes:
        return struct.pack(
            '<IIQQQQIIQQ',
            shstr_offsets[name], kind, 0, 0, content_offset, size, 0, 0, 1, 0,
        )

    sections = b''
    sections += b'\0' * section_size
    sections += section('.shstrtab', 3, shstr_offset, len(shstrtab))
    sections += section('.dynstr', 3, dynstr_offset, len(dynstr))
    sections += section('.dynamic', 6, dynamic_offset, len(dynamic))
    return bytes(header) + shstrtab + dynstr + dynamic + b'\0' * (section_offset - header_size - len(shstrtab) - len(dynstr) - len(dynamic)) + sections


class ManifestTest(unittest.TestCase):
    def test_manifest_declares_distributions_and_packages(self):
        manifest = deps.load_manifest()
        self.assertGreaterEqual(len(manifest['supported_distributions']), 2)
        ids = {entry['id'] for entry in manifest['supported_distributions']}
        self.assertIn('debian-13', ids)
        self.assertIn('ubuntu-24.04', ids)
        self.assertIn('libgtk-4-1', manifest['apt_packages'])
        self.assertIn('libgraphene-1.0-0', manifest['apt_packages'])
        self.assertIn('libcairo2', manifest['apt_packages'])
        self.assertIn('liblzo2-2', manifest['apt_packages'])

    def test_manifest_maps_the_reported_missing_libraries(self):
        manifest = deps.load_manifest()
        for soname in ('libgtk-4.so.1', 'libgraphene-1.0.so.0', 'libcairo-script-interpreter.so.2'):
            self.assertIsNotNone(deps.match_package(soname, manifest), soname)
        self.assertEqual(deps.match_package('liblzo2.so.2', manifest), 'liblzo2-2')
        self.assertIsNone(deps.match_package('libnot-declared-here.so.7', manifest))

    def test_base_libraries_need_no_extra_package(self):
        manifest = deps.load_manifest()
        self.assertTrue(deps.is_base_soname('libc.so.6', manifest))
        self.assertTrue(deps.is_base_soname('ld-linux-x86-64.so.2', manifest))
        self.assertFalse(deps.is_base_soname('libgtk-4.so.1', manifest))

    def test_invalid_manifest_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            broken = pathlib.Path(temporary) / 'broken.json'
            broken.write_text('{"schema": 2}', encoding='utf-8')
            with self.assertRaises(deps.CheckError):
                deps.load_manifest(broken)


class ElfParserTest(unittest.TestCase):
    def test_needed_entries_are_read(self):
        with tempfile.TemporaryDirectory() as temporary:
            binary = pathlib.Path(temporary) / 'app'
            binary.write_bytes(build_elf(['libgtk-4.so.1', 'libc.so.6']))
            self.assertEqual(deps.elf_needed(binary), ['libgtk-4.so.1', 'libc.so.6'])

    def test_non_elf_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            other = pathlib.Path(temporary) / 'note.txt'
            other.write_text('hello', encoding='utf-8')
            with self.assertRaises(deps.CheckError):
                deps.elf_needed(other)


class ClassifyTest(unittest.TestCase):
    def test_sonames_split_into_mapped_base_and_undeclared(self):
        manifest = deps.load_manifest()
        mapped, base, undeclared = deps.classify(
            ['libgtk-4.so.1', 'libc.so.6', 'libmystery.so.1'], manifest
        )
        self.assertEqual(mapped, {'libgtk-4.so.1': 'libgtk-4-1'})
        self.assertEqual(base, ['libc.so.6'])
        self.assertEqual(undeclared, ['libmystery.so.1'])

    def test_required_packages_follow_manifest_order(self):
        manifest = deps.load_manifest()
        mapped, _, _ = deps.classify(['libgtk-4.so.1', 'libcairo.so.2'], manifest)
        packages = deps.required_packages(mapped, manifest)
        self.assertEqual(packages, ['libgtk-4-1', 'libcairo2'])


class RenderTest(unittest.TestCase):
    def test_note_lists_distributions_packages_and_instructions(self):
        manifest = deps.load_manifest()
        note = deps.render_note(manifest)
        self.assertIn('Debian 13', note)
        self.assertIn('Ubuntu 24.04', note)
        self.assertIn('sudo apt-get install', note)
        self.assertIn('libgtk-4-1', note)
        self.assertIn('check-deps.sh', note)
        self.assertIn('退出码 127', note)

    def test_preflight_reports_missing_libraries_without_starting_the_app(self):
        manifest = deps.load_manifest()
        script = deps.render_preflight(manifest)
        self.assertIn('ldd', script)
        self.assertIn('not found', script)
        self.assertIn('sudo apt-get install', script)
        self.assertNotIn('SurrealCollaboration\n', script.replace('"$here/SurrealCollaboration"', ''))

    def test_release_note_is_short_and_actionable(self):
        manifest = deps.load_manifest()
        note = deps.render_release_note(manifest)
        self.assertIn('Debian 13', note)
        self.assertIn('sudo apt-get install', note)
        self.assertLess(len(note), 2000)


class VerifyTest(unittest.TestCase):
    def test_undeclared_soname_fails_the_package(self):
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            app = pathlib.Path(temporary) / 'app'
            app.mkdir()
            (app / 'SurrealCollaboration').write_bytes(build_elf(['libgtk-4.so.1', 'libmystery.so.1']))
            with self.assertRaises(deps.CheckError):
                deps.verify_app_dir(app, manifest)

    def test_declared_sonames_pass(self):
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            app = pathlib.Path(temporary) / 'app'
            app.mkdir()
            (app / 'SurrealCollaboration').write_bytes(
                build_elf(['libgtk-4.so.1', 'libgraphene-1.0.so.0', 'libc.so.6'])
            )
            report = deps.verify_app_dir(app, manifest)
            self.assertEqual(report['binaries'], ['SurrealCollaboration'])
            self.assertIn('libgtk-4-1', report['packages'])

    def test_package_without_documentation_is_rejected(self):
        import io
        import tarfile
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            archive = pathlib.Path(temporary) / 'pkg.tar.gz'
            payload = pathlib.Path(temporary) / 'payload'
            (payload / deps.APP_DIR_NAME).mkdir(parents=True)
            (payload / deps.APP_DIR_NAME / 'SurrealCollaboration').write_bytes(build_elf(['libc.so.6']))
            with tarfile.open(archive, 'w:gz') as tar:
                tar.add(payload / deps.APP_DIR_NAME, arcname=deps.APP_DIR_NAME)
            with self.assertRaises(deps.CheckError):
                deps.verify_package(archive, manifest, None)

    def test_documentation_is_written_next_to_the_binary(self):
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            app = pathlib.Path(temporary) / 'app'
            dist = pathlib.Path(temporary) / 'dist'
            app.mkdir()
            deps.write_package_docs(app, dist, manifest)
            self.assertTrue((app / deps.DOC_NAME).is_file())
            self.assertTrue((app / deps.PREFLIGHT_NAME).is_file())
            self.assertTrue((app / deps.PREFLIGHT_NAME).stat().st_mode & 0o111)
            self.assertTrue((dist / 'linux-runtime-dependencies.md').is_file())
            self.assertTrue((dist / 'linux-runtime-dependencies.json').is_file())

    def test_preflight_script_is_valid_shell(self):
        import subprocess
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            script = pathlib.Path(temporary) / 'check-deps.sh'
            script.write_text(deps.render_preflight(manifest), encoding='utf-8')
            result = subprocess.run(['sh', '-n', str(script)], capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_packaged_archive_with_documentation_is_accepted(self):
        import tarfile
        manifest = deps.load_manifest()
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            app = root / deps.APP_DIR_NAME
            app.mkdir()
            (app / deps.EXECUTABLE_NAME).write_bytes(build_elf(['libgtk-4.so.1', 'libc.so.6']))
            (app / deps.EXECUTABLE_NAME).chmod(0o755)
            deps.write_package_docs(app, root / 'dist', manifest)
            archive = root / 'pkg.tar.gz'
            with tarfile.open(archive, 'w:gz') as tar:
                tar.add(app, arcname=deps.APP_DIR_NAME)
            deps.verify_package(archive, manifest, None)

    def test_container_acceptance_installs_declared_packages_and_resolves_libraries(self):
        import subprocess
        manifest = deps.load_manifest()
        script = deps.container_script(manifest, 'pkg.tar.gz')
        self.assertIn('apt-get install -y --no-install-recommends libgtk-4-1', script)
        self.assertIn('ldd', script)
        self.assertIn('not found', script)
        self.assertIn(deps.DOC_NAME, script)
        self.assertIn(deps.PREFLIGHT_NAME, script)
        self.assertIn('/work/pkg.tar.gz', script)
        result = subprocess.run(['sh', '-n'], input=script, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
