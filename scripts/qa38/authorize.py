"""One disposable GitHub Mac only. Never change access controls or grant UI permissions."""
import os, secrets, subprocess, sys, time
from pathlib import Path
base=Path(os.environ['RUNNER_TEMP'])
assert sys.platform=='darwin' and os.environ['RUNNER_ENVIRONMENT']=='github-hosted'
assert os.environ['GITHUB_REF']=='refs/heads/qa/jiji-016-intel38'
keychain=base/'jiji-test-login.keychain-db'
password=base/'fixtures'/'test-login-password'
def security(*args):
    result=subprocess.run(['security',*args],capture_output=True)
    if result.returncode: raise RuntimeError('security operation failed: '+args[0])
    return result.stdout.decode().strip().strip('"')
def run():
    previous=security('default-keychain','-d','user')
    assert previous and not keychain.exists()
    secret=secrets.token_hex(16)
    password.write_text(secret)
    password.chmod(0o600)
    try:
        security('create-keychain','-p',secret,str(keychain))
        security('unlock-keychain','-p',secret,str(keychain))
        security('default-keychain','-d','user','-s',str(keychain))
        assert Path(security('default-keychain','-d','user')).samefile(keychain)
        children=[subprocess.Popen([sys.executable,'-u','scripts/qa38/run.py',role]) for role in ('a','c')]
        return max(int(child.wait()!=0) for child in children)
    finally:
        password.unlink(missing_ok=True)
        security('default-keychain','-d','user','-s',previous)
        if keychain.exists(): security('delete-keychain',str(keychain))
def respond(choice):
    assert choice in ('Allow','Always Allow')
    assert Path(security('default-keychain','-d','user')).samefile(keychain)
    # Only the exact visible password field of our test prompt. No global typing.
    script='''
tell application "System Events"
    if not UI elements enabled then return "Accessibility unavailable"
    tell process "SecurityAgent"
        if not frontmost then return "not frontmost"
        if count of windows is not 1 then return "ambiguous window"
        tell window 1
            set messageText to (value of every static text) as text
            if messageText does not contain "吉吉" or messageText does not contain "top.maplayer.collaboration.history" or messageText does not contain "jiji-test-login" then return "unverified dialog"
            if (count of text fields) is not 1 then return "no accessible password field"
            if subrole of text field 1 is not "AXSecureTextField" then return "not a secure field"
            set value of text field 1 to "PASSWORD"
            delay 0.4
            if not enabled of button "CHOICE" then return "button disabled"
            click button "CHOICE"
            return "clicked"
        end tell
    end tell
end tell
'''.replace('PASSWORD',password.read_text()).replace('CHOICE',choice)
    result=subprocess.run(['osascript','-'],input=script,text=True,capture_output=True,timeout=12)
    if result.returncode:
        import re
        code=re.findall(r'\((-?\d+)\)',result.stderr)
        print('system UI unavailable',code[-1:] or 'no AX status')
        return False
    print('system UI',choice,result.stdout.strip())
    return result.stdout.strip()=='clicked'
if __name__=='__main__': sys.exit(run())
