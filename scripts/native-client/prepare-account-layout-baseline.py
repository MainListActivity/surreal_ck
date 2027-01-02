#!/usr/bin/env python3
"""Prepare only an isolated renderer in the confirmed build-5 checkout.

No historical source is committed or packaged. Before screenshots use the
exact prior account panel and account-card source plus the prior confirmation
controls; only a synthetic caller and non-layout measurement listeners are
added. Reject a wrong baseline or dirty checkout.
"""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess

BASE = '3505ce9e4ce00605011e04203c1e2570c4ac47f2'
BLOBS = {
    'native-client/src/identity_ui.rs': '0fd428f22b1fd2aba90d95b5d93471025ee0fc2e',
    'native-client/src/identity_ui/enterprise_chat/local_clear.rs': 'bdad3ca8ea64430f666a92e84e5b553bd056a71a',
    'native-client/src/lib.rs': '37c7984969030eecb9a884e20633534f00015898',
    'native-client/src/first_screen.rs': '23891934a1280888fb28caa282c2bde11cb6dd04',
    'native-client/src/identity_ui/enterprise_chat/message_screen.rs': 'b25b17c4f60e8a8236c85de754868eb4f031508c',
    'native-client/src/identity_ui/enterprise_chat/message_screen/side_panels.rs': '59511a5cc639b3855eed81e0a81fde3129a83e31',
    'native-client/src/ui/mod.rs': '5c51f2ed0fea71bc164cdd52b273548e41236223',
    'native-client/src/collaboration_files/confirmed.rs': '6a1b5361f5d8c4d5866a727f7313521edc7db2fa',
    'native-client/src/collaboration_message/parts.rs': '2e5b13b75e462944477477f751a1ea3e1e8b360b',
    'native-client/src/collaboration_panels/details.rs': '6d4c2e0cff0c363bf5862158356900a3e2744278',
    'native-client/src/collaboration_panels/history_panel.rs': '00fec3945ef8f3e3e3b55fed884df159077c253e',
}


def read(root, name):
    return (root / name).read_text(encoding='utf-8')


def replace_once(text, before, after):
    if text.count(before) != 1:
        raise ValueError('baseline fixture anchor did not match exactly')
    return text.replace(before, after)


def region(text, start, stop):
    a = text.index(start)
    b = text.index(stop, a)
    return text[a:b]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--candidate', type=Path, required=True)
    args = parser.parse_args()
    old, new = args.baseline.resolve(), args.candidate.resolve()
    if old == new or subprocess.check_output(['git', '-C', old, 'rev-parse', 'HEAD'], text=True).strip() != BASE:
        raise ValueError('expected an independent exact build-5 source checkout')
    if subprocess.check_output(['git', '-C', old, 'status', '--porcelain'], text=True).strip():
        raise ValueError('expected a clean isolated baseline')
    for name, digest in BLOBS.items():
        if subprocess.check_output(['git', '-C', old, 'hash-object', name], text=True).strip() != digest:
            raise ValueError('baseline original product source did not match: ' + name)
        print('original-build5-blob', name, digest)

    identity = 'native-client/src/identity_ui.rs'
    identity_before = read(old, identity)
    identity_new = read(new, identity)
    account_body = region(identity_before, '    let account = ui::card()',
                          '    #[cfg(feature = "experimental-enterprise-signaling")]\n    let account = account.child(clear_controls);')
    # New helper signature is presentation-only. The account-body statements
    # actually built below are taken from the frozen source, not regenerated.
    account_helper = region(identity_new, 'fn account_content(', '    let account = ui::card()') + account_body + '    account\n}\n'
    # Locate the explicit wrappers by their final identities and preceding cfg.
    start = identity_new.rindex('#[cfg(', 0, identity_new.index('pub(crate) fn local_time_preview_fixture'))
    stop = identity_new.rindex('#[cfg(', 0, identity_new.index('pub(crate) fn files_formal_fixture'))
    wrappers = identity_new[start:stop]
    declaration = '''    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    pub(super) mod account_fixture;
'''
    identity_before = replace_once(identity_before, '    pub(super) mod local_clear;\n', '    pub(super) mod local_clear;\n' + declaration)
    start = identity_new.rindex('    #[cfg(', 0, identity_new.index('    pub(super) use message_screen::local_time_preview_fixture;'))
    stop = identity_new.index('    pub(super) use message_screen::local_time_preview_fixture;', start) + len('    pub(super) use message_screen::local_time_preview_fixture;')
    identity_before = replace_once(identity_before, '    mod message_screen;\n', '    mod message_screen;\n' + identity_new[start:stop] + '\n')
    (old / identity).write_text(identity_before + '\n' + account_helper + '\n' + wrappers, encoding='utf-8')

    lib = 'native-client/src/lib.rs'
    lib_before, lib_new = read(old, lib), read(new, lib)
    exact_panel = region(lib_before, '    let account_panel = scroll()', '    #[cfg(all(\n        any(target_os = "linux", target_os = "android"),\n        feature = "experimental-native-roster-sfu"\n    ))]')
    panel = '''fn render_account_panel(
    account: nsh_core::element::AnyElement,
    _account_confirmation: nsh_core::element::AnyElement,
    onboarding: impl Fn() -> bool + Copy + 'static,
    account_open: Signal<bool>,
) -> impl IntoElement {
''' + exact_panel + '    account_panel\n}\n'
    start = lib_new.rindex('#[cfg(', 0, lib_new.index('pub fn CollaborationLocalTimeFixture'))
    wrapper = lib_new[start:lib_new.index('// Standalone Linux development fixture for the actual message adapter', start)]
    # These two new fixture wrappers pin the candidate's language. The
    # frozen renderer predates localization and already renders its original
    # Chinese. Do not copy a new localization dependency into that baseline.
    locale_initializer = '    lang::install_fixture();\n'
    if wrapper.count(locale_initializer) != 2:
        raise ValueError('expected exactly two candidate-only locale initializers')
    wrapper = wrapper.replace(locale_initializer, '')
    if 'lang::' in wrapper:
        raise ValueError('new localization must not enter the old renderer')
    print('baseline-omitted-candidate-only-locale-initializers', 2)
    probe = region(read(new, 'native-client/src/local_time.rs'), '// Time visual probe:', '// End time visual probe.')
    # Only the measurement helper exists in the old fixture module: the
    # repaired timestamp formatter and its dependencies do not enter build 5.
    probe_module = 'pub mod local_time {\nuse nsh_core::prelude::*;\nuse std::time::Duration;\n' + probe + '}\n'
    (old / lib).write_text(lib_before + '\n' + panel + '\n' + wrapper + '\n' + probe_module, encoding='utf-8')

    ui = 'native-client/src/ui/mod.rs'
    ui_before, ui_new = read(old, ui), read(new, ui)
    # Restrict the measurement witness to the actual secondary button;
    # other shared button helpers may have the same constructor prefix.
    secondary_new = region(ui_new, 'fn secondary_control(', '/// 危险操作的次要按钮')
    witness = region(secondary_new, '    let control = button();\n    #[cfg(', '    control\n        .disabled(disabled)')
    start = ui_before.index('pub fn secondary(')
    stop = ui_before.index('/// 危险操作的次要按钮', start)
    secondary = ui_before[start:stop]
    # Candidate secondary_control separates the translated display label from
    # the stable measurement key. The original Build 5 secondary signature
    # already supplies its stable Chinese label. Only adapt the two witness
    # arguments back to that exact old parameter; preserve the old widgets.
    if secondary.count("label: &'static str") != 1:
        raise ValueError('original secondary witness parameter changed')
    witness = replace_once(witness, 'account_layout_witness_enabled(_witness)',
                           'account_layout_witness_enabled(label)')
    witness = replace_once(witness, 'account_layout_measure(_witness, reference)',
                           'account_layout_measure(label, reference)')
    if '_witness)' in witness or '_witness,' in witness:
        raise ValueError('candidate witness variable leaked into old renderer')
    secondary = replace_once(secondary, '    button()\n        .disabled(disabled)', witness + '    control\n        .disabled(disabled)')
    (old / ui).write_text(ui_before[:start] + secondary + ui_before[stop:], encoding='utf-8')

    fixture = 'native-client/src/identity_ui/enterprise_chat/account_fixture.rs'
    source = read(new, fixture)
    # The old controls element genuinely belongs inside the old scrolling card.
    source = replace_once(source, 'let account = account.child(controls.body).into_element(); // fixture-account-body', 'let account = account.child(controls).into_element(); // fixture-account-body')
    source = replace_once(source, 'let confirmation = controls.footer; // fixture-account-footer', 'let confirmation = view().into_element(); // fixture-account-footer')
    (old / fixture).write_text(source, encoding='utf-8')
    example = 'native-client/examples/collaboration_account_layout_preview.rs'
    shutil.copyfile(new / example, old / example)
    # Same time fixture drives the old actual presentation adapter, without
    # altering its original timestamp formatter or file-card layout.
    message = 'native-client/src/identity_ui/enterprise_chat/message_screen.rs'
    message_before = read(old, message)
    message_new = read(new, message)
    block = region(message_new, 'mod side_panels;', 'pub(in crate::identity_ui) fn activity_parallel_fixture')
    # The latter function's cfg belongs to the old source, so exclude it.
    block = block[:block.rindex('#[cfg(')].rstrip() + '\n'
    # rustfmt orders the module declaration before the original anchor.
    # Extract its full cfg separately: copying the wrapper alone does not
    # declare the real test-only module in the frozen checkout.
    module_end = message_new.index('mod local_time_fixture;') + len('mod local_time_fixture;')
    module_start = message_new.rindex('#[cfg(', 0, module_end)
    module_declaration = message_new[module_start:module_end] + '\n'
    (old / message).write_text(replace_once(message_before, 'mod side_panels;\n', module_declaration + block), encoding='utf-8')
    time_fixture = 'native-client/src/identity_ui/enterprise_chat/message_screen/local_time_fixture.rs'
    shutil.copyfile(new / time_fixture, old / time_fixture)
    time_example = 'native-client/examples/collaboration_local_time_preview.rs'
    shutil.copyfile(new / time_example, old / time_example)
    # Measure the actual same old controls. Replace only the original
    # button()/input() constructor; preserve all of its event handlers,
    # accessibility label, styles and layout exactly.
    visual_controls = [
        ('native-client/src/collaboration_message/parts.rs', '    let send = ui.intent_dispatch();\n    button()', '    '),
        ('native-client/src/collaboration_panels/details.rs', '                let open = open.clone();\n                button()', '                '),
        ('native-client/src/collaboration_panels/history_panel.rs', '                            let search = search.clone();\n                            input()', '                            '),
    ]
    for path, original, indent in visual_controls:
        prior = read(old, path)
        candidate = read(new, path)
        block = region(candidate, indent + '// Time visual probe control.', indent + '// End time visual probe control.') + indent + '// End time visual probe control.\n' + indent + 'control'
        ctor = original.splitlines()[-1]
        amended = replace_once(prior, original, original.removesuffix(ctor) + block)
        (old / path).write_text(amended, encoding='utf-8')
        assert replace_once(amended, original.removesuffix(ctor) + block, original) == prior
        print('baseline-visual-measurement-only', path, BLOBS[path])
    if subprocess.check_output(['git', '-C', old, 'hash-object', 'native-client/src/identity_ui/enterprise_chat/local_clear.rs'], text=True).strip() != BLOBS['native-client/src/identity_ui/enterprise_chat/local_clear.rs']:
        raise ValueError('old clear controls must be unmodified')
    print('baseline-exact-account-body-sha256', hashlib.sha256(account_body.encode()).hexdigest())
    print('baseline-exact-panel-sha256', hashlib.sha256(exact_panel.encode()).hexdigest())
    print('baseline-fixture-only-edits', identity, lib, ui, fixture, example, message, time_fixture, time_example)


if __name__ == '__main__':
    main()
