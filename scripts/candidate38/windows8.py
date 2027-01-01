"""Capture the unscrolled native chat and open/cancel its file chooser."""
import json
import time

def matrix(app,folder,Screen,send,wait):
    import ctypes
    from ctypes import wintypes as wt
    from pywinauto import Desktop
    import pyautogui as gui
    u=ctypes.windll.user32
    pid=app.process_id()
    app.restore()
    app.set_focus()
    time.sleep(1)
    initial=app.rectangle()
    desktop=Desktop(backend="win32")
    failures=[]
    def log(**fields):
        with (folder/"windows8.jsonl").open("a",encoding="utf-8") as out:
            print(json.dumps(dict(scene=scene,pid=pid,**fields)),file=out)
    def point():
        p=wt.POINT()
        assert u.ClientToScreen(app.handle,ctypes.byref(p))
        return p.x,p.y
    def foreground():
        assert u.GetForegroundWindow()==app.handle and app.process_id()==pid
    def drag_minimum():
        r=app.rectangle()
        start=next((pt for n in range(1,17)
                    if u.SendMessageW(app.handle,0x84,0,((r.bottom-n)<<16)|(r.right-n))==17
                    for pt in [(r.right-n,r.bottom-n)]),None)
        assert start, "no native sizing handle"
        assert gui.onScreen(*start)
        gui.moveTo(*start)
        gui.dragTo(r.left+60,r.top+60,duration=1.3,button="left")
        time.sleep(1)
        now=app.rectangle()
        return now.width(),now.height()
    for index,scene in enumerate(("default","minimum","max")):
        try:
            foreground()
            if scene=="default":
                # Reposition only. Never impose a guessed build-8 size.
                assert u.SetWindowPos(app.handle,0,0,0,0,0,0x0001|0x0004)
            if scene=="minimum":
                width,height=gui.size()
                app.move_window(0,0,width-16,height-60)
                time.sleep(1)
                start=app.rectangle()
                first=drag_minimum()
                second=drag_minimum()
                log(first=first,second=second)
                assert first==second and first!=(start.width(),start.height()),"minimum not established"
            if scene=="max":
                app.maximize()
                assert u.IsZoomed(app.handle)
            time.sleep(2)
            foreground()
            x,y=point()
            c=app.client_rect()
            w,h=c.width(),c.height()
            r=app.rectangle()
            log(client=[w,h],outer=[r.width(),r.height()],origin=[x,y],screen=list(gui.size()))
            if scene=="default":assert (r.width(),r.height())==(initial.width(),initial.height())
            assert x>=0 and y>=0 and x+w<=gui.size().width and y+h<=gui.size().height
            if scene=="minimum":
                dpi=u.GetDpiForWindow(app.handle)
                log(dpi=dpi)
                assert abs(w-800*dpi/96)<=3 and abs(h-560*dpi/96)<=3,"minimum client dimensions"
            frame=gui.screenshot(region=(x,y,w,h))
            foreground()
            frame.save(folder/(scene+"-private.png"))
            frame.crop((0,h//2,w,h)).save(folder/(scene+"-file.png"))
            s=Screen()
            hits=set((a,b) for a,b in s.matches("选择文件") if x<a<x+w and y+h//2<b<y+h)
            def gold(a,b):
                red,green,blue=frame.getpixel((a-x,b-y))[:3]
                return red>230 and 180<green<240 and blue<125
            hits=[(a,b) for a,b in hits if x+21<a<x+w-21 and y+10<b<y+h-10 and
                  sum(gold(i,j) for i in range(a-20,a+21,3) for j in range(b-9,b+10,3))>40]
            if not hits:
                # Only the enabled primary action in the left file row. Never
                # click a clipped control, the send button or a navigation icon.
                from PIL import ImageChops
                red,green,blue=frame.convert("RGB").split()
                mask=ImageChops.multiply(red.point(lambda v:255 if v>230 else 0),
                                         blue.point(lambda v:255 if v<125 else 0))
                mask=ImageChops.multiply(mask,green.point(lambda v:255 if 180<v<240 else 0))
                def spans(flags):
                    start=None
                    for i,on in enumerate([*flags,0]):
                        if on and start is None:start=i
                        if not on and start is not None:
                            yield start,i
                            start=None
                zone=mask.crop((0,h-210,min(w,200),h))
                for top,bottom in spans(zone.getprojection()[1]):
                    if 40<=bottom-top<=52 and bottom<210:
                        for left,right in spans(zone.crop((0,top,zone.width,bottom)).getprojection()[0]):
                            if 0<=left<=40 and 76<=right-left<=112:
                                hits.append((x+(left+right)//2,y+h-210+(top+bottom)//2))
            assert len(hits)==1,"unique visible enabled choose-file control required"
            foreground()
            assert not desktop.windows(process=pid,class_name="#32770",visible_only=True)
            gui.click(*hits[0])
            dialog=desktop.window(process=pid,class_name="#32770")
            dialog.wait("visible enabled",timeout=18)
            try:
                assert dialog.process_id()==pid and u.GetForegroundWindow()==dialog.handle
                edit=dialog.child_window(class_name="Edit",found_index=0)
                edit.wait("visible",timeout=5)
                assert dialog.child_window(control_id=1).exists()
                assert dialog.child_window(control_id=2).exists()
                dialog.capture_as_image().save(folder/(scene+"-chooser.png"))
                log(click=hits[0],dialog=dialog.class_name(),file_name_edit=True)
            finally:
                if dialog.exists() and u.GetForegroundWindow()==dialog.handle:
                    gui.press("esc")
            dialog.wait_not("visible",timeout=10)
            foreground()
            log(cancelled=True)
            # Real independent top-level window, leaving chat and sidebar visible.
            import subprocess,sys
            send(str(731610+index))
            other=subprocess.Popen([sys.executable,"-c","import tkinter as t;w=t.Tk();w.title('QA focus');w.geometry('136x44+770+8');w.after(100,w.focus_force);w.mainloop()"])
            try:
                focus=desktop.window(process=other.pid,title="QA focus")
                focus.wait("visible",timeout=10)
                focus.set_focus()
                time.sleep(1)
                assert u.GetForegroundWindow()==focus.handle
                def capture(name,expected):
                    assert u.GetForegroundWindow()==expected
                    gui.screenshot(region=(x,y,w,h)).save(folder/(scene+"-"+name+".png"))
                    assert u.GetForegroundWindow()==expected
                    log(event=name,foreground=expected,client=app.handle)
                capture("before",focus.handle)
                incoming=str(842610+index)
                for _ in range(24):
                    time.sleep(2)
                    if Screen().find(incoming): break
                capture("background",focus.handle)
                time.sleep(4)
                capture("background-held",focus.handle)
            finally:
                other.terminate()
                other.wait(timeout=10)
            app.set_focus()
            time.sleep(3)
            capture("foreground",app.handle)
            log(incoming=incoming,recognized=bool(Screen().find(incoming)))

        except Exception as exc:
            log(error=type(exc).__name__,line=exc.__traceback__.tb_lineno)
            failures.append(scene)
    if failures:raise RuntimeError("unverified Windows views: "+str(failures))
