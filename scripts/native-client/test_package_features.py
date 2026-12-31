"""Defensive package policy fixtures, not customer builds or platform smoke."""
import importlib.util
import tempfile
from pathlib import Path
import tomllib
import unittest
import package_features as policy

ROOT = Path(__file__).resolve().parents[2]


class PackageFeatureTests(unittest.TestCase):
    def test_same_platform_policy_for_candidate_and_official(self):
        for platform in policy.PLATFORMS:
            required = policy.enterprise(platform)
            self.assertIn(policy.CUSTOMER, required)
            self.assertEqual(policy.MEETING in required, platform == 'macos')
            policy.validate_actual(platform, required)
            if platform != 'android':
                candidate = policy.desktop_candidate(platform)
                self.assertTrue(set(required).issubset(candidate))
                policy.validate_actual(platform, candidate)
            if platform in ('windows', 'macos'):
                official = policy.desktop_preview(platform)
                self.assertTrue(set(required).issubset(official))
                policy.validate_actual(platform, official)

    def test_non_macos_actual_extra_meeting_or_roster_is_rejected(self):
        for platform in ('windows', 'linux', 'android'):
            for extra in (policy.MEETING, policy.ROSTER):
                with self.assertRaisesRegex(ValueError, '只允许 macOS'):
                    policy.validate_actual(platform, [*policy.enterprise(platform), extra])
            with self.assertRaises(ValueError):
                policy.validate_actual(platform, [policy.MEDIA, policy.FILES])
        with self.assertRaises(ValueError):
            policy.validate_actual('macos', [policy.CUSTOMER, policy.MEDIA, policy.FILES])

    def test_candidate_checks_actual_cargo_event_not_only_requested_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = dict(reason='compiler-artifact', executable=str(root / 'synthetic-executable'),
                        target={'name': 'surreal-collaboration', 'kind': ['bin'], 'src_path': str(root / 'native-client/src/main.rs')},
                        profile={'test': False, 'opt_level': '3'})
            for platform in ('windows', 'linux', 'macos'):
                event = base | {'features': policy.desktop_candidate(platform)}
                self.assertEqual(policy.verify_candidate_events(platform, [event], root)['meeting'], 'native' if platform == 'macos' else 'web-only')
                with self.assertRaises(ValueError):
                    policy.verify_candidate_events(platform, [event, event], root)
                if platform != 'macos':
                    with self.assertRaises(ValueError):
                        policy.verify_candidate_events(platform, [event | {'features': [*event['features'], policy.MEETING]}], root)

    def test_all_existing_package_entrypoints_share_policy_and_marker(self):
        app = tomllib.loads((ROOT / 'native-client/Cargo.toml').read_text(encoding='utf-8'))['features']
        self.assertEqual(set(app[policy.CUSTOMER]), {policy.MEDIA, policy.FILES})
        host = tomllib.loads((ROOT / 'native-client/android-host/Cargo.toml').read_text(encoding='utf-8'))['features']
        self.assertIn('app/' + policy.CUSTOMER, host['enterprise-collaboration'])
        self.assertIn('enterprise-collaboration', host['workspace-test'])
        self.assertNotIn('app/' + policy.MEETING, host['enterprise-collaboration'])
        scripts = ROOT / 'scripts/native-client'
        candidate = (ROOT / '.github/workflows/jiji-workspace.yml').read_text(encoding='utf-8')
        self.assertIn('package_features.py --platform "$target" --candidate', candidate)
        self.assertIn('--candidate --cargo-events "$events"', candidate)
        self.assertNotIn('features=desktop,github-manual-updates,experimental-enterprise-meeting', candidate)
        self.assertIn('policy.desktop_preview(target)', (scripts / 'desktop-enterprise-preview.py').read_text(encoding='utf-8'))
        self.assertIn('policy.validate_actual(target, features)', (scripts / 'build-desktop-app.py').read_text(encoding='utf-8'))
        self.assertIn("policy.enterprise('linux')", (scripts / 'enable-official-linux-enterprise-features.py').read_text(encoding='utf-8'))
        self.assertIn('ANDROID_ENTERPRISE_COLLABORATION=1', (scripts / 'package.sh').read_text(encoding='utf-8'))
        self.assertIn('--features enterprise-collaboration', (scripts / 'build-android-host.sh').read_text(encoding='utf-8'))
        lib = (ROOT / 'native-client/src/lib.rs').read_text(encoding='utf-8')
        self.assertIn('not(target_os = "macos"), feature = "experimental-enterprise-meeting"', lib)
        self.assertIn('feature = "customer-collaboration"', lib)

    def test_formal_artifact_rejects_extra_native_meeting(self):
        source = ROOT / 'scripts/native-client/build-desktop-app.py'
        spec = importlib.util.spec_from_file_location('test_desktop_builder_policy', source)
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            event = {'reason': 'compiler-artifact', 'executable': str(root / 'fixture.exe'),
                     'target': {'name': 'surreal-collaboration', 'kind': ['bin'], 'src_path': str(root / 'native-client/src/main.rs')},
                     'profile': {'test': False, 'opt_level': '3'},
                     'features': [*builder.FEATURES['windows'], policy.MEETING]}
            with self.assertRaisesRegex(ValueError, '只允许 macOS'):
                builder.desktop.artifact([event], 'windows', root, builder.FEATURES['windows'])
            with self.assertRaisesRegex(ValueError, '只允许 macOS'):
                builder.stage(event, 'windows', root / 'output', {}, 'x86_64-pc-windows-msvc')
            self.assertFalse((root / 'output').exists())


if __name__ == '__main__':
    unittest.main()
