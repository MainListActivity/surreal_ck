"""Update only candidate metadata in the clean release worktree."""
import json, re, subprocess
from pathlib import Path
root=Path("native-client")
cfg=root/"nsh.json"
doc=json.loads(cfg.read_text())
assert doc['build']<9 and doc['version'] in ('0.1.4','0.1.5')
edits={cfg:cfg.read_text().replace('"'+doc['version']+'"','"0.1.6"').replace('"build": '+str(doc['build']),'"build": 9')}
for rel in ('Cargo.toml','Cargo.lock','android-host/Cargo.lock'):
    path=root/rel
    text,n=re.subn(r'(name = "nsh-app-native-client"\nversion = ")'+re.escape(doc['version'])+'"',r'\g<1>0.1.6"',path.read_text())
    assert n==1
    edits[path]=text
for path,text in edits.items():path.write_text(text)
assert json.loads(cfg.read_text())['build']==9
subprocess.run(['python3','scripts/native-client/check-version.py'],check=True)
