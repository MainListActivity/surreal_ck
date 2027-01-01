#!/usr/bin/env python3
"""Instrument only the exact Build 7 renderer; keep its original layouts."""
import hashlib
from pathlib import Path
import subprocess
import sys

old, candidate = map(Path, sys.argv[1:3])
patch = (candidate / "scripts/native-client/file-controls-build7-fixture.patch").resolve()
expected_commit = "657df20ce48cf72ae9498834fe9e8b4b4406d822"
assert subprocess.check_output(["git","-C",str(old),"rev-parse","HEAD"],text=True).strip() == expected_commit
assert hashlib.sha256(patch.read_bytes()).hexdigest() == "c3f1bc81881662b4eff225d9d2ebddacba8f6a1042ddb00c0b47b3417688702f"
known = {
    "native-client/src/identity_ui.rs": "3537a49c6b6dde717b062b450497d1c0446cb9c0",
    "native-client/src/identity_ui/enterprise_chat/low_window_fixture.rs": "55a87926de844eb07eacc288427aabe145684cf1",
    "native-client/src/enterprise_file_tools.rs": "8a92e244993995c15ab456658150df697182d10f",
    "native-client/src/file_ui.rs": "8f3413d9ae37d49ad52751e607972c291b3ff46d",
    "native-client/src/ui/mod.rs": "82da2aad2ffdeee52ed37293dccb01f967f7c1e7",
    "native-client/src/lib.rs": "60e5212571a9ce6af0fa825529208bc30dae3657",
    "native-client/src/collaboration_message/mod.rs": "f76a86a37ec4788aafaa121ddcff5e388b9edcd2",
}
for path, sha in known.items():
    actual = subprocess.check_output(["git","-C",str(old),"hash-object",path],text=True).strip()
    assert actual == sha, (path,actual)
    print(f"build7-source:{path}:{actual}",flush=True)
added = {"native-client/examples/collaboration_file_controls_preview.rs",
         "native-client/src/identity_ui/enterprise_chat/file_controls_fixture.rs"}
assert all(not (old/p).exists() for p in added)
base = ["git","-C",str(old),"apply","--index","--unidiff-zero"]
subprocess.run([*base,"--check",str(patch)],check=True)
subprocess.run([*base,str(patch)],check=True)
actual = set(subprocess.check_output(["git","-C",str(old),"diff","--cached","--name-only"],text=True).splitlines())
assert actual == (set(known)-{"native-client/src/collaboration_message/mod.rs"}) | added
assert subprocess.check_output(["git","-C",str(old),"hash-object","native-client/src/collaboration_message/mod.rs"],text=True).strip()==known["native-client/src/collaboration_message/mod.rs"]
print("baseline: exact Build 7 plus only shared synthetic chooser/receipt/click probes; no corrected layout",flush=True)
