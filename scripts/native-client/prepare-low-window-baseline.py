#!/usr/bin/env python3
"""Compile the exact Build 6 source with only the new synthetic fixture caller.

None of the old message, header, composer, rail, file or account layouts is
replaced. The old host expression is copied verbatim into a fixture-only
helper, because the old source had it inline in the real identity host.
"""
from pathlib import Path
import shutil
import subprocess
import sys

old, new = map(Path, sys.argv[1:3])
expected = "ad4a58672b281495c31db5efc79a5e5b79abd830"
assert subprocess.check_output(["git", "-C", str(old), "rev-parse", "HEAD"], text=True).strip() == expected
known = {
    "native-client/src/collaboration_message/mod.rs": "2b9bd40ac458afde13c1821205d77ffa1fe8e44b",
    "native-client/src/collaboration_message/chat_header.rs": "7ba8bd10e2ba0626f605a3051fdb5ce72eec3827",
    "native-client/src/collaboration_message/session_list.rs": "935b9c67b1ee3b2ff02326cc53c8d0fef67ff293",
    "native-client/src/collaboration_message/composer.rs": "6f2b5b7c0369d1fe22f5d8c14befa350d8934303",
    "native-client/src/identity_ui.rs": "1bd4a714777cbdb708b776e3362efcdf173b2d40",
    "native-client/src/lib.rs": "60172c1dd638b8e75c45d1751bff27e2e64b9fe0",
    "native-client/src/identity_ui/enterprise_chat/message_screen.rs": "d531a4e9722a42ef3a34cad02ec57f1e83876b30",
}
for path, sha in known.items():
    actual = subprocess.check_output(["git", "-C", str(old), "hash-object", path], text=True).strip()
    assert actual == sha, (path, actual)
    print(f"baseline-source:{path}:{actual}")
def replace_once(path, anchor, insertion):
    p = old / path
    text = p.read_text()
    assert text.count(anchor) == 1, (path, anchor)
    p.write_text(text.replace(anchor, insertion, 1))
cfg = '#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop", feature = "experimental-enterprise-files"))]'
identity = "native-client/src/identity_ui.rs"
old_host = '''    let chat_panel = view().flex_1().min_h(px(0.)).child(chat_panel).child(
        scroll()
            .keyboard_taps(KeyboardTaps::Handled)
            .max_h(px(220.))
            .style_when(
                || crate::shell::narrow() && keyboard_height().0 > 0.,
                |s| s.hidden(),
            )
            .child(files.view()),
    );'''
text = (old / identity).read_text()
assert text.count(old_host) == 1
# Exact old layout, only as a callable helper in the standalone example.
expr = old_host.removeprefix("    let chat_panel = ").removesuffix(";").replace(".child(chat_panel)", ".child(chat)", 1).replace(".child(files.view())", ".child(files)", 1)
with (old / identity).open("a") as f:
    f.write("\n" + cfg + "\nfn message_with_file_transfer(chat: impl IntoElement, files: impl IntoElement) -> impl IntoElement {\n    " + expr + "\n}\n")
replace_once(identity, "    pub(super) mod account_fixture;", "    pub(super) mod account_fixture;\n    " + cfg + "\n    pub(super) mod low_window_fixture;")
with (old / identity).open("a") as f:
    f.write("\n" + cfg + "\npub(crate) fn low_window_preview_fixture() -> impl IntoElement { enterprise_chat::low_window_fixture::fixture() }\n")
with (old / "native-client/src/lib.rs").open("a") as f:
    f.write("\n" + cfg + "\n#[component]\npub fn CollaborationLowWindowFixture() -> impl IntoElement { apply_theme(); identity_ui::low_window_preview_fixture() }\n")
for path in [
    "native-client/src/identity_ui/enterprise_chat/low_window_fixture.rs",
    "native-client/examples/collaboration_low_window_preview.rs",
]:
    shutil.copyfile(new / path, old / path)
assert (old / identity).read_text().count(old_host) == 1
print("baseline: exact old layouts, only isolated callers and identical original file host expression")
