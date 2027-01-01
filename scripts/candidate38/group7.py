"""Isolated Windows layout supplement only. No production account, package or signing."""
from pathlib import Path
import subprocess,sys,time
from windows7 import matrix
if sys.argv[1]=='prepare':
    r=Path('native-client/src')
    for name,tokens in [('lib.rs',['pub fn CollaborationLowWindowFixture()']),('identity_ui.rs',['pub(crate) fn low_window_preview_fixture()', 'pub(super) mod low_window_fixture;'])]:
        p=r/name;s=p.read_text()
        for token in tokens:
            i=s.index(token);a=s.rindex('#[cfg(',0,i)
            gate=s[a:i]
            assert gate.count('target_os = "linux"')==1 and 'debug_assertions' in gate
            s=s[:a]+gate.replace('target_os = "linux"','target_os = "windows"')+s[i:]
        p.write_text(s)
    p=r/'main.rs';s=p.read_text()
    assert s.count('nsh_app_native_client::App')==1
    p.write_text(s.replace('nsh_app_native_client::App','nsh_app_native_client::CollaborationLowWindowFixture'))
    sys.exit()
from pywinauto import Desktop
p=subprocess.Popen(['native-client/target/debug/surreal-collaboration.exe','--low-window-fixture','--group'])
try:
    app=Desktop(backend='win32').window(process=p.pid,title_re='.*团队协同.*')
    app.wait('visible',timeout=45);app.set_focus();time.sleep(4)
    import pyautogui as gui
    app.move_window(8,8,916,549);time.sleep(1)
    gui.click(866,139);time.sleep(2)
    matrix(app,'isolated-group','group')
finally:p.kill();p.wait()
