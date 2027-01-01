"""Capture a single authenticated Windows process. A joined group can use the same matrix."""
import json,time
from pathlib import Path
def matrix(app,folder,scene):
    import pyautogui as gui
    import ctypes,ctypes.wintypes
    u=ctypes.windll.user32
    folder=Path(folder)
    folder.mkdir(parents=True,exist_ok=True)
    app.restore();app.set_focus();time.sleep(1)
    initial=app.rectangle()
    pid=app.process_id()
    for label,w,h in [('default',initial.width(),initial.height()),('min',200,150),('max',0,0)]:
        if w:app.move_window(8,8,w,h)
        else:app.maximize()
        time.sleep(2)
        assert app.process_id()==pid and u.GetForegroundWindow()==app.handle
        outer=app.rectangle()
        origin=ctypes.wintypes.POINT()
        assert u.ClientToScreen(app.handle,ctypes.byref(origin))
        x,y=origin.x,origin.y
        b=app.client_rect()
        print(scene,label,x,y,b.width(),b.height(),gui.size(),flush=True)
        assert x>=0 and y>=0 and x+b.width()<=gui.size().width and y+b.height()<=gui.size().height
        if not w:assert u.IsZoomed(app.handle)
        if label=='min':assert outer.width()<=210 and outer.height()<=160
        def capture(suffix):
            assert u.GetForegroundWindow()==app.handle and app.process_id()==pid
            shot=gui.screenshot(region=(x,y,b.width(),b.height()))
            assert u.GetForegroundWindow()==app.handle
            name=f'{scene}-{label}{suffix}.png'
            shot.save(folder/name)
            with (folder/'windows7.jsonl').open('a') as f:
                print(json.dumps(dict(file=name,pid=pid,outer=[outer.width(),outer.height()],client=[b.width(),b.height()])),file=f)
        capture('')
        if scene=='file':
            gui.moveTo(x+b.width()//2,y+b.height()-12)
            gui.scroll(-8);time.sleep(1);capture('-end');gui.scroll(8);time.sleep(1)
    app.restore();app.move_window(8,8,initial.width(),initial.height());time.sleep(1)
if __name__=='__main__':
    import argparse
    from pywinauto import Desktop
    p=argparse.ArgumentParser()
    p.add_argument('pid',type=int);p.add_argument('folder')
    p.add_argument('scene',choices=['private','account','file','group'])
    a=p.parse_args()
    matrix(Desktop(backend='win32').window(process=a.pid,title_re='.*团队协同.*'),a.folder,a.scene)
