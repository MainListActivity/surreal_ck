import json,os,subprocess as sp,time,re,sys,tempfile,shutil
from pathlib import Path
os.umask(0o077)
base=Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as work:
 os.chdir(work)
 shutil.copy(base/'login.cjs','.')
 ids='abc'
 addr={k:f'qa-jiji-cand-1230-{k}@qa.maplayer.top' for k in ids}
 for k in ids:
  data=os.environ.pop('JIJI_CAND_'+k.upper())
  assert json.loads(data)['email']==addr[k]
  Path(k+'.json').write_text(data)
  Path('data-'+k).mkdir()
 def start(k,phase):
  log=Path(phase+k+'.log')
  env=dict(os.environ,ROLE=k,ROUND=phase,TEST_WORKSPACE='qa-jiji-cand-1230-a',TEST_CHAT_DIR=str(Path('data-'+k).resolve()),FIXTURE=str(Path(k+'.json').resolve()),**{'TEST_MEMBER_'+j:addr[j] for j in ids})
  with log.open('wb') as out:
   p=sp.Popen([os.environ['DRIVER'],'real_pair_endpoint','--ignored','--nocapture'],env=env,stdout=out,stderr=sp.STDOUT)
  return p,log
 def check(p,log,tag):
  for _ in range(500):
   if tag in log.read_text().splitlines():return
   if p.poll()!=None:break
   time.sleep(.4)
  raise RuntimeError(log.name+' stopped before '+tag)
 ps=[]
 try:
  for k in ids:
   p,log=start(k,'first')
   ps.append(p)
   check(p,log,'DIRECTORY')
  for p in ps:assert p.wait(550)==0
  for k in ids:
   p,log=start(k,'lookup')
   ps.append(p)
   assert p.wait(260)==0
  exec((base/'verify.py').read_text())
 finally:
  for p in ps:
   if p.poll()==None:p.terminate();p.wait(15)
  for log in sorted(Path().glob('*.log')):
   print(log.name)
   for line in log.read_text().splitlines():
    if re.fullmatch(r'TIMING [a-zA-Z0-9.= µ?-]{1,90}|OFFLINE group unavailable after [0-9]+ ms|CLEARED close_ok=(true|false) reset=(true|false)|LOGIN|LISTENING|DIRECTORY|DONE|SEARCH_DONE',line):print(line)
