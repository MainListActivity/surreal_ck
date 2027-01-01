param(
    [Parameter(Mandatory=$true)][string]$Exe,
    [Parameter(Mandatory=$true)][string]$Output
)
$ErrorActionPreference = 'Stop'
$Exe = (Resolve-Path $Exe).Path
New-Item -ItemType Directory -Force $Output | Out-Null
$Output = (Resolve-Path $Output).Path
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class JijiWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct MinMax { public Point Reserved, MaxSize, MaxPosition, MinTrack, MaxTrack; }
    [StructLayout(LayoutKind.Sequential)] public struct Monitor { public int Size; public Rect MonitorArea, Work; public int Flags; }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out Rect r);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetMonitorInfoW(IntPtr monitor, ref Monitor info);
    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtrW(IntPtr hwnd, int index);
    [DllImport("user32.dll")] public static extern bool AdjustWindowRectExForDpi(ref Rect r, uint style, bool menu, uint ex, uint dpi);
    [DllImport("user32.dll", EntryPoint="SendMessageW")] public static extern IntPtr GetMinMax(IntPtr hwnd,uint msg,IntPtr w,ref MinMax m);
    [DllImport("user32.dll", EntryPoint="SendMessageW")] public static extern IntPtr SendRaw(IntPtr hwnd,uint msg,IntPtr w,IntPtr l);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd,int cmd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd,uint msg,IntPtr w,IntPtr l);
    public static IntPtr Location(int x,int y) { return new IntPtr(unchecked((int)((uint)(ushort)x | ((uint)(ushort)y << 16)))); }
}
'@

function Read-Geometry($hwnd) {
    $outer = New-Object JijiWindow+Rect
    $client = New-Object JijiWindow+Rect
    if (![JijiWindow]::GetWindowRect($hwnd,[ref]$outer) -or ![JijiWindow]::GetClientRect($hwnd,[ref]$client)) {
        throw "Actual window geometry unavailable"
    }
    return @{ outer = @(($outer.Right-$outer.Left),($outer.Bottom-$outer.Top));
              client = @(($client.Right-$client.Left),($client.Bottom-$client.Top));
              frame = $outer }
}
function Assert-Near($actual,$desired,$label,$tolerance=2) {
    if ([math]::Abs($actual[0]-$desired[0]) -gt $tolerance -or [math]::Abs($actual[1]-$desired[1]) -gt $tolerance) {
        throw "$label actual=$($actual -join 'x') expected=$($desired -join 'x')"
    }
}
function Save-Frame($hwnd,$name) {
    if ([JijiWindow]::GetForegroundWindow() -ne $hwnd) { throw "Window not in foreground for actual screenshot" }
    $r = (Read-Geometry $hwnd).frame
    $screen = [Windows.Forms.SystemInformation]::VirtualScreen
    $x=[Math]::Max($r.Left,$screen.Left); $y=[Math]::Max($r.Top,$screen.Top)
    $width=[Math]::Min($r.Right,$screen.Right)-$x; $height=[Math]::Min($r.Bottom,$screen.Bottom)-$y
    if ($width -le 0 -or $height -le 0) { throw "No visible native window pixels" }
    $bitmap = [Drawing.Bitmap]::new($width,$height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($x,$y,0,0,$bitmap.Size)
        $bitmap.Save((Join-Path $Output "$name.png"),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
    $h = (Get-FileHash (Join-Path $Output "$name.png") -Algorithm SHA256).Hash.ToLower()
    Write-Host "windows-policy:original ${name}.png $width x $height SHA256=$h"
}
$previous = [JijiWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($previous -eq [IntPtr]::Zero) { throw "Per-monitor DPI verification unavailable" }
$p=$null; $hwnd=[IntPtr]::Zero
try {
    # Actual binary, debug-only isolated root; same desktop host/register
    # path as the app, no real account, auth, network or media.
    $p = Start-Process -FilePath $Exe -ArgumentList '--window-policy-fixture' -PassThru
    for($i=0;$i -lt 100;$i++) {
        Start-Sleep -Milliseconds 200
        $p.Refresh()
        if ($p.HasExited) { throw "Native fixture exited" }
        $hwnd=$p.MainWindowHandle
        if ($hwnd -ne [IntPtr]::Zero) { break }
    }
    if ($hwnd -eq [IntPtr]::Zero) { throw "No actual native fixture window" }
    $dpi=[JijiWindow]::GetDpiForWindow($hwnd)
    if ($dpi -eq 0) { throw "Actual window DPI unavailable" }
    $monitor=New-Object JijiWindow+Monitor
    $monitor.Size=[Runtime.InteropServices.Marshal]::SizeOf([type]'JijiWindow+Monitor')
    if (![JijiWindow]::GetMonitorInfoW([JijiWindow]::MonitorFromWindow($hwnd,2),[ref]$monitor)) { throw "Actual monitor work area unavailable" }
    $dec=New-Object JijiWindow+Rect
    $style=[uint32]([JijiWindow]::GetWindowLongPtrW($hwnd,-16).ToInt64() -band 0xffffffffL)
    $ex=[uint32]([JijiWindow]::GetWindowLongPtrW($hwnd,-20).ToInt64() -band 0xffffffffL)
    if (![JijiWindow]::AdjustWindowRectExForDpi([ref]$dec,$style,$false,$ex,$dpi)) { throw "Decoration measurement failed" }
    $work=@(($monitor.Work.Right-$monitor.Work.Left),($monitor.Work.Bottom-$monitor.Work.Top))
    $extra=@(($dec.Right-$dec.Left),($dec.Bottom-$dec.Top))
    $available=@([math]::Floor(($work[0]-$extra[0])*96/$dpi),[math]::Floor(($work[1]-$extra[1])*96/$dpi))
    if ($available[0] -le 0 -or $available[1] -le 0) { throw 'Invalid work area' }
    $initial=@([int]([math]::Ceiling([math]::Min(1180,$available[0])*$dpi/96)+$extra[0]),
               [int]([math]::Ceiling([math]::Min(760,$available[1])*$dpi/96)+$extra[1]))
    $minimum=@([int]([math]::Ceiling([math]::Min(800,$available[0])*$dpi/96)+$extra[0]),
               [int]([math]::Ceiling([math]::Min(560,$available[1])*$dpi/96)+$extra[1]))
    # Wait only for first native host creation/registration. The OS query
    # must return the newly installed minimum, not NSH's original 200×150.
    for($i=0;$i -lt 40;$i++) {
        $mmi=New-Object JijiWindow+MinMax
        [void][JijiWindow]::GetMinMax($hwnd,0x24,[IntPtr]::Zero,[ref]$mmi)
        $observed=@($mmi.MinTrack.X,$mmi.MinTrack.Y)
        if ($observed[0] -eq $minimum[0] -and $observed[1] -eq $minimum[1]) { break }
        Start-Sleep -Milliseconds 200
    }
    $start=Read-Geometry $hwnd
    $partial=[ordered]@{dpi=$dpi;workArea=$work;decoration=$extra;
        expectedOuterDefault=$initial;actualOuterDefault=$start.outer;actualClientDefault=$start.client;
        expectedOuterMin=$minimum;actualNativeMinTrack=$observed}
    $partial | ConvertTo-Json -Depth 4 | Tee-Object -FilePath (Join-Path $Output 'windows-initial.json') | Write-Host
    if ([JijiWindow]::GetForegroundWindow() -ne $hwnd -and ![JijiWindow]::SetForegroundWindow($hwnd)) { throw "Unable to focus native fixture" }
    Start-Sleep -Milliseconds 350
    Save-Frame $hwnd "windows-default"
    Assert-Near $observed $minimum "Actual WM_GETMINMAXINFO minimum" 0
    Assert-Near $start.outer $initial "Initial outer frame"
    Assert-Near $start.client @(($initial[0]-$extra[0]),($initial[1]-$extra[1])) "Initial real client"
    $fr=$start.frame
    if($fr.Left -lt $monitor.Work.Left-2 -or $fr.Top -lt $monitor.Work.Top-2 -or
       $fr.Right -gt $monitor.Work.Right+2 -or $fr.Bottom -gt $monitor.Work.Bottom+2) { throw "Initial frame outside usable work area" }

    # Actual Windows sizing gesture, not SetWindowPos (which can ignore
    # WM_GETMINMAXINFO). Find a real bottom-right native sizing hit target.
    $hit=$null
    for($n=1;$n -le 16;$n++) {
        $x=$fr.Right-$n; $y=$fr.Bottom-$n
        $role=[JijiWindow]::SendRaw($hwnd,0x84,[IntPtr]::Zero,[JijiWindow]::Location($x,$y)).ToInt64()
        if($role -eq 17) { $hit=@($x,$y); break }
    }
    if($null -eq $hit) { throw "No actual bottom-right resize hit target" }
    if(![JijiWindow]::SetCursorPos($hit[0],$hit[1])) { throw "Cursor placement failed" }
    [JijiWindow]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    try {
        Start-Sleep -Milliseconds 180
        if(![JijiWindow]::SetCursorPos($fr.Left+100,$fr.Top+100)) { throw "Actual drag failed" }
        Start-Sleep -Milliseconds 350
    } finally { [JijiWindow]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }
    Start-Sleep -Milliseconds 500
    $small=Read-Geometry $hwnd
    Save-Frame $hwnd "windows-minimum"
    Assert-Near $small.outer $minimum "Actual resize stops at minimum" 3
    Assert-Near $small.client @(($minimum[0]-$extra[0]),($minimum[1]-$extra[1])) "Actual minimum client" 3
    [void][JijiWindow]::ShowWindow($hwnd,3)
    Start-Sleep -Milliseconds 700
    if(![JijiWindow]::IsZoomed($hwnd)) { throw "Real OS maximize did not occur" }
    $large=Read-Geometry $hwnd
    Save-Frame $hwnd "windows-maximized"
    $report=[ordered]@{
        sourceCommit=$env:EXPECTED_HEAD; platform='Windows isolated native debug binary';
        dpi=$dpi; workArea=$work; decoration=$extra; availableClientLogical=$available;
        expectedOuterDefault=$initial; actualOuterDefault=$start.outer; actualClientDefault=$start.client;
        actualNativeMinTrack=$observed; actualDraggedOuter=$small.outer; actualDraggedClient=$small.client;
        actualMaximizedOuter=$large.outer; actualMaximizedClient=$large.client; actualOsMaximized=$true;
    }
    $report | ConvertTo-Json -Depth 5 | Tee-Object -FilePath (Join-Path $Output 'windows-policy.json') | Write-Host
} catch {
    Write-Host "Windows window-policy probe failed at script line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
    throw
} finally {
    if($p -and !$p.HasExited) {
        if($hwnd -ne [IntPtr]::Zero) { [void][JijiWindow]::PostMessageW($hwnd,0x10,[IntPtr]::Zero,[IntPtr]::Zero) }
        if(!$p.WaitForExit(8000)) {
            $p.Kill()
            $p.WaitForExit()
            throw "Isolated fixture did not exit normally"
        }
    }
    [void][JijiWindow]::SetThreadDpiAwarenessContext($previous)
}
