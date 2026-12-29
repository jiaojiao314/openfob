#!/usr/bin/env python3
"""Small allow-listed bridge to the isolated open-skydive runtime."""
from __future__ import annotations
import argparse, asyncio, json, os, subprocess, sys, time
from pathlib import Path

VERSION = "0.1.5"
SAFE_LAUNCH = {"Calculator", "TextEdit"}

def imports():
    import openskydive
    from openskydive.act.quartz import QuartzBackend
    from openskydive.act.executor import Executor, Command, Frame, SessionClock
    from openskydive.types import DisplayGeometry
    return openskydive, QuartzBackend, Executor, Command, Frame, SessionClock, DisplayGeometry

APP_ALIASES = {
    "calculator": {"calculator", "计算器", "com.apple.calculator"},
    "计算器": {"calculator", "计算器", "com.apple.calculator"},
    "textedit": {"textedit", "文本编辑", "文本编辑器", "com.apple.textedit"},
    "文本编辑": {"textedit", "文本编辑", "文本编辑器", "com.apple.textedit"},
    "notes": {"notes", "备忘录", "com.apple.notes"},
    "备忘录": {"notes", "备忘录", "com.apple.notes"},
    "chrome": {"chrome", "google chrome", "谷歌浏览器", "com.google.chrome"},
    "google chrome": {"chrome", "google chrome", "谷歌浏览器", "com.google.chrome"},
    "谷歌浏览器": {"chrome", "google chrome", "谷歌浏览器", "com.google.chrome"},
    "finder": {"finder", "访达", "com.apple.finder"},
    "访达": {"finder", "访达", "com.apple.finder"},
}
def _norm(value):
    return str(value or '').strip().lower().replace('.app','')
def _candidates(requested):
    key=_norm(requested); return APP_ALIASES.get(key,{key}) | {key}
def _window_matches(w, requested):
    import AppKit, Quartz
    owner=_norm(w.get(Quartz.kCGWindowOwnerName,'')); pid=int(w.get(Quartz.kCGWindowOwnerPID,0) or 0)
    vals={owner}
    app=AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid) if pid else None
    if app:
        vals.add(_norm(app.localizedName()))
        vals.add(_norm(app.bundleIdentifier()))
        url=app.bundleURL()
        if url: vals.add(_norm(url.lastPathComponent()))
    wanted=_candidates(requested)
    if vals & wanted: return True
    # Quartz owner fallback keeps discovery working even when NSRunningApplication is transient.
    owner_alias={'计算器':'calculator','文本编辑':'textedit','备忘录':'notes','访达':'finder','谷歌浏览器':'google chrome'}
    return owner_alias.get(owner,owner) in wanted
def windows(app: str):
    import Quartz
    rows = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements, Quartz.kCGNullWindowID) or []
    out=[]
    for w in rows:
        if not _window_matches(w,app): continue
        b=w.get(Quartz.kCGWindowBounds) or {}
        width=float(b.get('Width',b.get('w',0))); height=float(b.get('Height',b.get('h',0)))
        if width<100 or height<100: continue
        owner=str(w.get(Quartz.kCGWindowOwnerName,'') or '')
        out.append({"windowId":int(w.get(Quartz.kCGWindowNumber,0)),"appName":owner,"windowTitle":str(w.get(Quartz.kCGWindowName,'') or ''),"x":float(b.get('X',0)),"y":float(b.get('Y',0)),"width":width,"height":height,"displayScale":1.0,"layer":int(w.get(Quartz.kCGWindowLayer,0))})
    return [x for x in out if x['layer']==0] or out

def locate(app, launch=False):
    ws=windows(app)
    if not ws and launch and app in SAFE_LAUNCH:
        subprocess.run(["open","-a",app], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(40):
            time.sleep(.1); ws=windows(app)
            if any(w["layer"]==0 and w["width"]>=100 and w["height"]>=100 for w in ws): break
    if not ws:
        for _ in range(10):
            time.sleep(.1); ws=windows(app)
            if ws: break
    if not ws: raise RuntimeError(f"target window not found: {app}")
    return max(ws,key=lambda x:x['width']*x['height'])

def capture(w, out):
    Path(out).parent.mkdir(parents=True,exist_ok=True)
    subprocess.run(["screencapture","-l",str(w['windowId']),"-x","-o",out],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)

def health():
    import openskydive
    try:
        import Quartz
        quartz=True
    except Exception: quartz=False
    try:
        import ScreenCaptureKit
        screen=True
    except Exception:
        try: import Quartz; screen=True
        except Exception: screen=False
    print(json.dumps({"ok":True,"openskydiveVersion":getattr(openskydive,'__version__',VERSION),"quartzAvailable":quartz,"screenCaptureAvailable":screen,"pythonPath":sys.executable},ensure_ascii=False))

def act(args):
    _, QuartzBackend, Executor, Command, Frame, SessionClock, DisplayGeometry = imports()
    initial=windows(args.app); before=max(initial,key=lambda x:x['width']*x['height']) if initial else locate(args.app); expected=int(args.window_id)
    if before['windowId']!=expected: raise RuntimeError("target window identity changed")
    action=json.loads(args.action_json)
    tool=action.get('tool'); a=action.get('args') or {}
    nx=float(a.get('normX',.5)); ny=float(a.get('normY',.5))
    if not (0.02<=nx<=.98 and .02<=ny<=.98): raise RuntimeError("normalized coordinate outside safety bounds")
    # Re-verify immediately before input, and target only this window.
    current_rows=windows(args.app); current=max(current_rows,key=lambda x:x['width']*x['height']) if current_rows else before
    if current['windowId']!=expected or any(abs(current[k]-before[k])>.5 for k in ('x','y','width','height')): raise RuntimeError("target window moved unexpectedly")
    subprocess.run(["osascript","-e",f'tell application {args.app!r} to activate'],check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    w=current; point=(w['x']+nx*w['width'],w['y']+ny*w['height'])
    # The upstream Executor + QuartzBackend generate and post the actual CGEvents.
    verb={'vision_click':'click','vision_double_click':'double','vision_type':'type','vision_scroll':'scroll','vision_hotkey':'press'}.get(tool)
    if tool=='noop': verb=None
    if not verb: pass
    else:
        if verb in ('click','double'): cmdargs={'x':point[0],'y':point[1]}
        elif verb=='type': cmdargs={'text':str(a.get('text',''))}
        elif verb=='scroll': cmdargs={'x':point[0],'y':point[1],'dx':0,'dy':(-400 if a.get('direction')=='up' else 400)*max(1,min(10,int(a.get('amount',1))))}
        else:
            key=str(a.get('key','')).upper(); mods=[str(x).upper() for x in a.get('modifiers',[])]
            cmdargs={'keys':mods+[key]}
        frame=Frame(Path(args.out).read_bytes() if Path(args.out).exists() else b'',max(1,int(w['width'])),max(1,int(w['height'])),0,display=DisplayGeometry(0,w['x'],w['y'],w['width'],w['height'],1.0))
        cmd=Command(verb,cmdargs,json.dumps(cmdargs))
        res=asyncio.run(Executor(QuartzBackend(),SessionClock(),live=True).execute(cmd,frame))
        if res.error: raise RuntimeError(res.error)
    time.sleep(.25); post=locate(args.app)
    capture(post,args.out)
    print(json.dumps({"ok":True,"executedAction":action,"screenPoint":{"x":round(point[0],1),"y":round(point[1],1)},"postBounds":post,"postImagePath":args.out,"openskydiveVersion":VERSION},ensure_ascii=False))

def observe(args):
    w=locate(args.app,args.launch); capture(w,args.out)
    print(json.dumps({k:v for k,v in w.items() if k!='layer'}|{"ok":True,"imagePath":args.out,"openskydiveVersion":VERSION},ensure_ascii=False))

p=argparse.ArgumentParser(); sub=p.add_subparsers(dest='cmd',required=True); sub.add_parser('health')
o=sub.add_parser('observe'); o.add_argument('--app',required=True);o.add_argument('--out',required=True);o.add_argument('--launch',action='store_true')
a=sub.add_parser('act');a.add_argument('--app',required=True);a.add_argument('--window-id',required=True);a.add_argument('--action-json',required=True);a.add_argument('--out',required=True)
args=p.parse_args()
try:
    (health() if args.cmd=='health' else {'observe':observe,'act':act}[args.cmd](args))
except Exception as e:
    print(json.dumps({"ok":False,"error":str(e)},ensure_ascii=False));sys.exit(1)
