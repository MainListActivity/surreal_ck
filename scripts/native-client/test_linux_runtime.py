"""Tests for the shipped Linux runtime preflight and release instructions."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent


class LinuxRuntimeTests(unittest.TestCase):
    def test_notes_and_clean_image_use_the_same_packages(self):
        command = [sys.executable, str(HERE / 'linux-runtime.py')]
        packages = subprocess.check_output([*command, 'packages'], text=True).strip()
        notes = subprocess.check_output([*command, 'notes', 'x86_64'], text=True, encoding='utf-8')
        self.assertIn(f'sudo apt-get install {packages}\n', notes)
        self.assertLessEqual(
            {'libgtk-4-1', 'libgraphene-1.0-0', 'libcairo-script-interpreter2', 'liblzo2-2'},
            set(packages.split()),
        )
        for item in ('Debian 13', 'Ubuntu 24.04 LTS', 'SurrealCK-linux-x86_64.tar.gz',
                     './check-runtime.sh\n./SurrealCollaboration'):
            self.assertIn(item, notes)

    @unittest.skipIf(sys.platform == 'win32', 'Linux runtime preflight is a POSIX shell script')
    def test_preflight_checks_relative_binary_and_rejects_unresolved_dependencies(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / 'Surreal Collaboration'
            package.mkdir()
            script = package / 'check-runtime.sh'
            shutil.copyfile(HERE / 'check-linux-runtime.sh', script)
            binary = package / 'SurrealCollaboration'
            binary.write_text('#!/bin/sh\nexit 99\n')
            binary.chmod(0o755)
            ldd = root / 'ldd'
            ldd.write_text('''#!/bin/sh
test "$#" -eq 2 && test "$1" = -r && test -x "$2" || exit 3
printf '%s\\n' "$TEST_LDD_OUTPUT"
exit "$TEST_LDD_STATUS"
''')
            ldd.chmod(0o755)

            cases = (
                (0, 'libgtk-4.so.1 => /lib/libgtk-4.so.1 (0x1234)', True),
                (0, 'libgtk-4.so.1 => not found', False),
                (0, "version `GLIBC_2.41' not found", False),
                (0, 'undefined symbol: gtk_widget_example', False),
                (1, 'not a dynamic executable', False),
            )
            for status, output, success in cases:
                with self.subTest(ldd_output=output):
                    env = os.environ | {
                        'PATH': f'{root}{os.pathsep}{os.environ["PATH"]}',
                        'TEST_LDD_OUTPUT': output,
                        'TEST_LDD_STATUS': str(status),
                    }
                    result = subprocess.run(['sh', str(script)], cwd=root, env=env,
                                            capture_output=True, text=True, encoding='utf-8')
                    self.assertEqual(result.returncode == 0, success, result.stderr)
                    if not success:
                        self.assertIn('README.md', result.stderr)
                        self.assertIn(output, result.stderr)


if __name__ == '__main__':
    unittest.main()
