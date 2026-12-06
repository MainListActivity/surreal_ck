import os
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


helper = runpy.run_path(str(Path(__file__).with_name("sck-delivery-update")))
RELEASE = "aabbccd-ci35"
CURRENT = "112233a-ci34"
PREVIOUS = "222333a-ci33"
OLDER = "333444a-ci32"


class SudoersTest(unittest.TestCase):
    def test_uses_sudo_1_9_9_compatible_glob(self):
        config = Path(__file__).with_name("sck-delivery-update.sudoers")
        result = subprocess.run(["visudo", "-cf", config], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotRegex(config.read_text(encoding="utf-8"), r"[\^$]")


class UpdateTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup((temp := TemporaryDirectory()).cleanup)
        root = Path(temp.name).resolve()
        self.origin = root / "origin"
        self.delivery = root / "delivery"
        self.credentials = root / "state" / "credentials"
        self.source = self.origin / "releases" / RELEASE
        (self.source / "deployer/src").mkdir(parents=True)
        (self.source / "deployer/src/update-gate.ts").touch()
        (self.origin / "current").symlink_to(self.source)
        self.destination = self.delivery / "releases" / RELEASE
        for name in (CURRENT, PREVIOUS, OLDER):
            (self.delivery / "releases" / name).mkdir(parents=True)
        (self.delivery / "current").symlink_to(self.delivery / "releases" / CURRENT)
        (self.delivery / "previous").symlink_to(Path("releases") / PREVIOUS)
        self.fence = self.delivery / ".update-fence"
        self.before = []
        self.restarts = []
        self.healthy = True
        self.rollback_healthy = True
        self.installed = True
        self.quiet = True
        self.source_uid = os.geteuid()
        self.update = helper["update"]

    def run_update(self, name=RELEASE):
        def restart_healthy():
            self.assertTrue(self.fence.is_file())
            self.restarts.append((self.delivery / "current").resolve().name)
            return self.rollback_healthy if self.restarts[-1] == CURRENT else self.healthy

        def ready():
            self.assertTrue(self.fence.is_file())
            self.before.append((self.delivery / "current").resolve().name)
            return self.quiet

        with patch.dict(self.update.__globals__, {
            "unit_installed": lambda: self.installed,
            "origin_uid": lambda: self.source_uid,
            "restart_healthy": restart_healthy,
            "ready": ready,
            "probe": lambda *_args, **_options: self.healthy,
            "sleep": lambda _: self.assertFalse(self.fence.exists()),
        }):
            return self.update(self.origin, self.delivery, self.credentials, name)

    def test_cli_rejects_paths_extra_arguments_and_uppercase(self):
        main = helper["main"]
        invalid_args = (
            [], [RELEASE, "extra"], [RELEASE + " extra"], [RELEASE + "x"],
            ["../" + RELEASE], ["AABBCCD-ci35"], [RELEASE + "\n"],
        )
        updater = Mock()
        with patch.dict(main.__globals__, {"update": updater}):
            for args in invalid_args:
                with self.subTest(args=args), patch("builtins.print") as output:
                    self.assertEqual(main(args), 2)
                    output.assert_called_once_with("invalid-release")
        updater.assert_not_called()
        self.assertFalse(self.fence.exists())

    def test_symlinked_release_is_rejected_even_if_inside_origin(self):
        actual = self.source.with_name("payload")
        self.source.rename(actual)
        self.source.symlink_to(actual)
        with self.assertRaises(ValueError):
            self.run_update()
        self.assertEqual(self.restarts, [])

    def test_rejects_release_owned_by_another_user(self):
        self.source_uid += 1
        with self.assertRaises(ValueError):
            self.run_update()
        self.assertFalse(self.destination.exists())
        self.assertEqual(self.restarts, [])

    def test_origin_current_must_match(self):
        (self.origin / "current").unlink()
        (self.origin / "current").symlink_to(self.source.with_name(OLDER))
        with self.assertRaises(ValueError):
            self.run_update()
        self.assertEqual(self.restarts, [])

    def test_copy_allows_internal_pnpm_links_and_rejects_escaping_links(self):
        executable = self.source / "deployer/start"
        executable.write_text("fixture")
        executable.chmod(0o777)
        modules = self.source / "node_modules"
        modules.mkdir()
        (modules / "fixture").symlink_to("../deployer/start")
        (modules / "escape").symlink_to("../../current")
        with self.assertRaises(ValueError):
            self.run_update()
        self.assertFalse(self.destination.exists())
        self.assertEqual(self.restarts, [])
        (modules / "escape").unlink()
        umask = os.umask(0o077)
        try:
            self.assertEqual(self.run_update(), "updated")
        finally:
            os.umask(umask)
        program = self.destination / "node_modules/fixture"
        self.assertEqual(program.read_text(), "fixture")
        self.assertTrue(program.is_symlink())
        self.assertEqual(program.stat().st_mode & 0o777, 0o755)
        self.assertEqual(program.stat().st_uid, os.geteuid())
        self.assertEqual(program.parent.stat().st_mode & 0o777, 0o755)

    def test_missing_unit_skips_before_reading_release(self):
        self.installed = False
        (self.origin / "current").unlink()
        self.assertEqual(self.run_update(), "unit-not-installed")
        self.assertEqual(self.restarts, [])
        self.assertFalse(self.destination.exists())

    def test_credentials_or_active_work_defer_without_restarting(self):
        self.credentials.mkdir(parents=True)
        (self.credentials / "fixture").mkdir()
        self.assertEqual(self.run_update(), "deferred")
        self.assertEqual(self.before, [])
        (self.credentials / "fixture").rmdir()
        self.quiet = False
        self.assertEqual(self.run_update(), "deferred")
        self.assertEqual(self.before, [CURRENT] * 3)
        self.assertEqual(self.restarts, [])
        self.assertFalse(self.destination.exists())
        self.assertFalse(self.fence.exists())

    def test_health_failure_rolls_back_to_immediately_previous_release(self):
        self.healthy = False
        self.assertEqual(self.run_update(), "rolled-back")
        self.assertEqual(self.restarts, [RELEASE, CURRENT])
        self.assertEqual((self.delivery / "current").resolve().name, CURRENT)
        self.assertEqual((self.delivery / "previous").resolve().name, PREVIOUS)
        self.assertFalse(self.destination.exists())
        self.assertFalse(self.fence.exists())

    def test_failed_rollback_is_reported_and_preserves_the_older_copy(self):
        self.healthy = self.rollback_healthy = False
        self.destination.mkdir()
        (self.destination / "original").touch()
        self.assertEqual(self.run_update(), "rollback-unhealthy")
        self.assertEqual(self.restarts, [RELEASE, CURRENT])
        self.assertTrue((self.destination / "original").is_file())
        self.assertEqual((self.delivery / "current").resolve().name, CURRENT)
        self.assertEqual((self.delivery / "previous").resolve().name, PREVIOUS)
        self.assertFalse(self.fence.exists())

    def test_success_keeps_current_and_previous_and_can_be_retried(self):
        adjacent = self.delivery / "releases" / "notes"
        adjacent.mkdir()
        symlink = self.delivery / "releases" / "444555a-ci31"
        symlink.symlink_to(adjacent)
        self.destination.mkdir()
        (self.destination / "original").touch()
        self.assertEqual(self.run_update(), "updated")
        self.assertTrue((self.destination / "deployer/src/update-gate.ts").is_file())
        self.assertFalse((self.destination / "original").exists())
        self.assertEqual((self.delivery / "current").resolve().name, RELEASE)
        self.assertEqual((self.delivery / "previous").resolve().name, CURRENT)
        self.assertEqual({p.name for p in self.destination.parent.iterdir()}, {RELEASE, CURRENT, "notes", symlink.name})
        self.assertEqual(self.run_update(), "already-current")
        self.assertEqual(self.restarts, [RELEASE])
        self.assertFalse(self.fence.exists())


if __name__ == "__main__":
    unittest.main()
