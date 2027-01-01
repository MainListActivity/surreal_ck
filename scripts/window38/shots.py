import time,subprocess,ctypes
from pathlib import Path
from pywinauto import Desktop
import pyautogui as g
u=ctypes.windll.user32
out=Path('shots');out.mkdir(exist_ok=True)
for case in ('private','account','files','group'):
 p=subprocess.Popen(['native-client/target/debug/surreal-collaboration.exe',case])
 try:
  app=Desktop(backend='win32').window(process=p.pid,title_re='.*团队协同.*')
  app.wait('visible',timeout=36);app.set_focus();time.sleep(3)
  for label,w,h in [('default',916,549),('small',496,399),('min',200,150),('max',0,0)]:
   if w: app.move_window(8,8,w,h)
   else:app.maximize()
   time.sleep(1.4)
   x,y=app.client_to_screen((0,0));b=app.client_rect()
   def save(tag):
    g.screenshot().crop((x,y,x+b.width(),y+b.height())).save(out/f'{case}-{label}{tag}.png')
   print(case,label,b,flush=True);save('')
   if case=='files':
    g.moveTo(x+b.width()//2,y+b.height()-14);g.scroll(-7);time.sleep(1);save('-end')
 finally:p.kill();p.wait()
