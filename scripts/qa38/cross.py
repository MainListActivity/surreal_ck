import os, sys, subprocess, json
from pathlib import Path
assert os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted'
base=Path(os.environ['RUNNER_TEMP'])
fixtures=base/'fixtures'
fixtures.mkdir(mode=0o700)
children=[]
try:
    for role in 'abc':
        account=os.environ.pop('QA_'+role.upper())
        assert json.loads(account)['email']==f'qa-jiji-016-group38-{role}@qa.maplayer.top'
        with (fixtures/role).open('x') as f:
            os.chmod(f.name,0o600)
            f.write(account)
    failed=False
    for trial in (range(1,4) if sys.platform=='darwin' else [3]):
        print('TRIAL',trial,flush=True)
        (base/f'trial-{trial}').mkdir()
        for role in 'abc':
            children.append(subprocess.Popen([sys.executable,'-u','scripts/qa38/run.py',role],
                env=dict(os.environ,JIJI_TRIAL=str(trial))))
        codes=[p.wait() for p in children[-3:]]
        print('END TRIAL',trial,codes,flush=True)
        failed |= any(codes)
    sys.exit(int(failed))
finally:
    for p in children:
        if p.poll() is None:p.kill()
    for role in 'abc':(fixtures/role).unlink(missing_ok=True)
