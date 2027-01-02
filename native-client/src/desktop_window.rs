//! App-owned desktop window limits. NSH 0.4 has an initial size but no
//! public minimum-size option. Keep its existing run_app and native loop.
#[path = "window_title.rs"]
mod window_title;
pub const TITLE: &str = window_title::ZH;
pub const DEFAULT_SIZE: (i32, i32) = (1180, 760);
pub const MIN_SIZE: (i32, i32) = (800, 560);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Limits {
    initial: (i32, i32),
    minimum: (i32, i32),
}

fn client_limits(available: (i32, i32)) -> Option<Limits> {
    let (w, h) = available;
    if w <= 0 || h <= 0 {
        return None;
    }
    Some(Limits {
        initial: (w.min(DEFAULT_SIZE.0), h.min(DEFAULT_SIZE.1)),
        minimum: (w.min(MIN_SIZE.0), h.min(MIN_SIZE.1)),
    })
}

// Windows tracks outer dimensions in physical pixels; user policy is in
// logical client points. Floor the available client before rounding up the
// requested frame so neither size exceeds the actual monitor work area.
#[cfg(any(target_os = "windows", test))]
fn physical_limits(work: (i32, i32), decoration: (i32, i32), dpi: u32) -> Option<Limits> {
    if dpi == 0 || decoration.0 < 0 || decoration.1 < 0 {
        return None;
    }
    let available = (
        work.0.checked_sub(decoration.0)?,
        work.1.checked_sub(decoration.1)?,
    );
    if available.0 <= 0 || available.1 <= 0 {
        return None;
    }
    let logical = |v: i32| i32::try_from(i64::from(v) * 96 / i64::from(dpi)).ok();
    let limits = client_limits((logical(available.0)?, logical(available.1)?))?;
    let outer = |r: (i32, i32)| -> Option<(i32, i32)> {
        let px = |v: i32, extra: i32| {
            i32::try_from((i64::from(v) * i64::from(dpi) + 95) / 96 + i64::from(extra)).ok()
        };
        Some((px(r.0, decoration.0)?, px(r.1, decoration.1)?))
    };
    Some(Limits {
        initial: outer(limits.initial)?,
        minimum: outer(limits.minimum)?,
    })
}

#[cfg(any(target_os = "windows", test))]
fn centered_frame(work: (i32, i32, i32, i32), size: (i32, i32)) -> Option<(i32, i32)> {
    let (left, top, right, bottom) = work;
    let width = right.checked_sub(left)?;
    let height = bottom.checked_sub(top)?;
    if size.0 <= 0 || size.1 <= 0 || size.0 > width || size.1 > height {
        return None;
    }
    Some((
        left.checked_add((width - size.0) / 2)?,
        top.checked_add((height - size.1) / 2)?,
    ))
}

#[cfg(any(target_os = "linux", test))]
fn gtk_monitor_limits(geometry: (i32, i32)) -> Option<Limits> {
    if geometry.0 <= 0 || geometry.1 <= 0 {
        return None;
    }
    client_limits((
        geometry.0.saturating_sub(32).max(1),
        geometry.1.saturating_sub(96).max(1),
    ))
}

#[cfg(target_os = "windows")]
mod windows_host {
    use super::*;
    use nsh_platform_windows::windows::{
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
            Graphics::Gdi::{
                GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
            },
            System::Threading::{GetCurrentProcessId, GetCurrentThreadId},
            UI::{
                HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow},
                Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    EnumThreadWindows, GA_ROOT, GWL_EXSTYLE, GWL_STYLE, GetAncestor, GetClassNameW,
                    GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId, KillTimer,
                    MINMAXINFO, SWP_NOACTIVATE, SWP_NOZORDER, SetTimer, SetWindowPos,
                    WINDOW_EX_STYLE, WINDOW_STYLE, WM_GETMINMAXINFO, WM_NCDESTROY,
                },
            },
        },
        core::BOOL,
    };
    use std::cell::Cell;

    const SUBCLASS: usize = 0x4a49_4a49;
    thread_local! {
        static SCHEDULED: Cell<bool> = const { Cell::new(false) };
        static HANDLED: Cell<bool> = const { Cell::new(false) };
    }

    fn sizing(hwnd: HWND) -> Option<(RECT, Limits)> {
        // SAFETY: called with the app's live window on its UI thread.
        unsafe {
            let dpi = GetDpiForWindow(hwnd);
            let mut monitor = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if dpi == 0
                || !GetMonitorInfoW(
                    MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
                    &mut monitor,
                )
                .as_bool()
            {
                return None;
            }
            let style = WINDOW_STYLE(GetWindowLongPtrW(hwnd, GWL_STYLE) as u32);
            let ex = WINDOW_EX_STYLE(GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32);
            let mut decoration = RECT::default();
            AdjustWindowRectExForDpi(&mut decoration, style, false, ex, dpi).ok()?;
            let work = monitor.rcWork;
            let dims = (
                work.right.checked_sub(work.left)?,
                work.bottom.checked_sub(work.top)?,
            );
            let extra = (
                decoration.right.checked_sub(decoration.left)?,
                decoration.bottom.checked_sub(decoration.top)?,
            );
            Some((work, physical_limits(dims, extra, dpi)?))
        }
    }

    unsafe extern "system" fn resize_limits(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        // SAFETY: this is the installed subclass on the same UI thread.
        // Let NSH own every message, maximize/tray/keyboard/chrome, and
        // only replace the minimum tracking size for our own window.
        unsafe {
            if msg == WM_NCDESTROY {
                let _ = RemoveWindowSubclass(hwnd, Some(resize_limits), SUBCLASS);
                return DefSubclassProc(hwnd, msg, wparam, lparam);
            }
            let result = DefSubclassProc(hwnd, msg, wparam, lparam);
            if msg == WM_GETMINMAXINFO
                && let Some(info) = (lparam.0 as *mut MINMAXINFO).as_mut()
                && let Some((_, limits)) = sizing(hwnd)
            {
                info.ptMinTrackSize.x = limits.minimum.0;
                info.ptMinTrackSize.y = limits.minimum.1;
            }
            result
        }
    }

    unsafe extern "system" fn collect(hwnd: HWND, argument: LPARAM) -> BOOL {
        // SAFETY: EnumThreadWindows calls synchronously with our Vec
        // pointer; restrict to this process/thread, top-level NSH window,
        // and exact title. Never pick an arbitrary first match.
        unsafe {
            let mut pid = 0;
            let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == GetCurrentProcessId()
                && thread == GetCurrentThreadId()
                && GetAncestor(hwnd, GA_ROOT) == hwnd
            {
                let mut class = [0_u16; 64];
                let mut title = [0_u16; 128];
                let c = GetClassNameW(hwnd, &mut class);
                let t = GetWindowTextW(hwnd, &mut title);
                if c > 0
                    && t > 0
                    && class[..c as usize]
                        .iter()
                        .copied()
                        .eq("NshWindow".encode_utf16())
                    && (title[..t as usize]
                        .iter()
                        .copied()
                        .eq(window_title::ZH.encode_utf16())
                        || title[..t as usize]
                            .iter()
                            .copied()
                            .eq(window_title::EN.encode_utf16()))
                    && let Some(windows) = (argument.0 as *mut Vec<HWND>).as_mut()
                {
                    windows.push(hwnd);
                }
            }
        }
        BOOL(1)
    }

    unsafe extern "system" fn after_create(_hwnd: HWND, _message: u32, timer: usize, _time: u32) {
        // SAFETY: this timer was created by the NSH UI thread before it
        // opened its top-level view. Dispatch only starts after creation.
        // Try cancellation even on a repeated callback after a rare failure.
        let cancelled = unsafe { KillTimer(None, timer) };
        if HANDLED.with(|handled| handled.replace(true)) {
            return;
        }
        if cancelled.is_err() {
            eprintln!("desktop-window-policy: could not cancel initial timer");
            return;
        }
        let mut windows = Vec::<HWND>::new();
        let ok = unsafe {
            EnumThreadWindows(
                GetCurrentThreadId(),
                Some(collect),
                LPARAM((&mut windows as *mut Vec<HWND>) as isize),
            )
        };
        if !ok.as_bool() || windows.len() != 1 {
            eprintln!("desktop-window-policy: unique own Windows window not found");
            return;
        }
        let hwnd = windows[0];
        let Some((work, limits)) = sizing(hwnd) else {
            eprintln!("desktop-window-policy: Windows work area unavailable");
            return;
        };
        // SAFETY: exact own window from this UI thread, no global hook.
        if !unsafe { SetWindowSubclass(hwnd, Some(resize_limits), SUBCLASS, 0) }.as_bool() {
            eprintln!("desktop-window-policy: Windows minimum not installed");
            return;
        }
        let Some((x, y)) = centered_frame(
            (work.left, work.top, work.right, work.bottom),
            limits.initial,
        ) else {
            eprintln!("desktop-window-policy: invalid Windows frame");
            return;
        };
        if unsafe {
            SetWindowPos(
                hwnd,
                None,
                x,
                y,
                limits.initial.0,
                limits.initial.1,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )
        }
        .is_err()
        {
            eprintln!("desktop-window-policy: Windows initial frame not applied");
            return;
        }
        eprintln!(
            "desktop-window-policy: Windows work area {:?}, outer initial {:?}, outer minimum {:?}",
            (work.right - work.left, work.bottom - work.top),
            limits.initial,
            limits.minimum
        );
    }

    pub(super) fn install() {
        if SCHEDULED.with(|scheduled| scheduled.replace(true)) {
            return;
        }
        // SAFETY: NSH invokes component registration on its UI thread.
        // This is a single thread-message timer, not a process/global hook.
        if unsafe { SetTimer(None, 0, 1, Some(after_create)) } == 0 {
            eprintln!("desktop-window-policy: Windows initial timer unavailable");
        }
    }
}

#[cfg(target_os = "macos")]
fn install_macos() {
    use nsh_platform_macos::{
        objc2::MainThreadMarker,
        objc2_app_kit::{NSApplication, NSScreen},
        objc2_foundation::NSSize,
    };
    let Some(mtm) = MainThreadMarker::new() else {
        eprintln!("desktop-window-policy: AppKit main thread unavailable");
        return;
    };
    // NSH creates and titles the NSWindow before component registration.
    // Keep its delegate, menu, chrome and centering untouched.
    let app = NSApplication::sharedApplication(mtm);
    let windows = app.windows();
    let matching: Vec<_> = windows
        .iter()
        .filter(|w| window_title::matches(&w.title().to_string()))
        .collect();
    let [window] = matching.as_slice() else {
        eprintln!("desktop-window-policy: unique own Mac window not found");
        return;
    };
    let Some(screen) = window.screen().or_else(|| NSScreen::mainScreen(mtm)) else {
        eprintln!("desktop-window-policy: Mac work area unavailable");
        return;
    };
    let available = window.contentRectForFrameRect(screen.visibleFrame()).size;
    let Some(limits) = client_limits((
        available.width.floor() as i32,
        available.height.floor() as i32,
    )) else {
        return;
    };
    let size = |r: (i32, i32)| NSSize::new(f64::from(r.0), f64::from(r.1));
    window.setContentMinSize(size(limits.minimum));
    window.setContentSize(size(limits.initial));
    eprintln!("desktop-window-policy: Mac visibleFrame client limits {limits:?}");
}

#[cfg(target_os = "linux")]
fn install_linux() {
    use gtk::prelude::*;
    use nsh_platform_linux::gtk4 as gtk;
    let Some(app) =
        gtk::gio::Application::default().and_then(|app| app.downcast::<gtk::Application>().ok())
    else {
        eprintln!("desktop-window-policy: GTK app unavailable");
        return;
    };
    let matching: Vec<_> = app
        .windows()
        .into_iter()
        .filter(|w| w.title().as_deref().is_some_and(window_title::matches))
        .collect();
    let [window] = matching.as_slice() else {
        eprintln!("desktop-window-policy: unique own GTK window not found");
        return;
    };
    let apply = |window: &gtk::Window| {
        let monitor = window
            .surface()
            .and_then(|surface| surface.display().monitor_at_surface(&surface))
            .or_else(|| {
                gtk::gdk::Display::default()
                    .and_then(|display| display.monitors().item(0))
                    .and_then(|item| item.downcast::<gtk::gdk::Monitor>().ok())
            });
        let Some(monitor) = monitor else {
            eprintln!("desktop-window-policy: GTK monitor unavailable");
            return;
        };
        // GTK4/Wayland does not expose an exact desktop work area. Reserve
        // conservative panel/decor margins in GDK logical monitor geometry;
        // the compositor retains final placement/size authority.
        let geometry = monitor.geometry();
        let Some(limits) = gtk_monitor_limits((geometry.width(), geometry.height())) else {
            return;
        };
        window.set_size_request(limits.minimum.0, limits.minimum.1);
        window.set_default_size(limits.initial.0, limits.initial.1);
        eprintln!("desktop-window-policy: GTK monitor geometry fallback {limits:?}");
    };
    if window.is_realized() {
        apply(window);
    } else {
        window.connect_realize(apply);
    }
}

pub fn install() {
    #[cfg(target_os = "windows")]
    windows_host::install();
    #[cfg(target_os = "macos")]
    install_macos();
    #[cfg(target_os = "linux")]
    install_linux();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logical_available_area_caps_initial_and_minimum() {
        assert_eq!(
            client_limits((1920, 1080)),
            Some(Limits {
                initial: DEFAULT_SIZE,
                minimum: MIN_SIZE
            })
        );
        assert_eq!(
            client_limits((1000, 510)),
            Some(Limits {
                initial: (1000, 510),
                minimum: (800, 510)
            })
        );
        assert_eq!(
            client_limits((720, 460)),
            Some(Limits {
                initial: (720, 460),
                minimum: (720, 460)
            })
        );
        assert_eq!(client_limits((0, 500)), None);
    }
    #[test]
    fn windows_decoration_and_dpi_are_real_outer_units() {
        for dpi in [96, 120, 144, 192] {
            let extra = (16, 40);
            for work in [(1920, 1080), (1024, 680), (820, 510)] {
                let limits = physical_limits(work, extra, dpi).unwrap();
                assert!(
                    limits.minimum.0 <= limits.initial.0 && limits.minimum.1 <= limits.initial.1
                );
                assert!(limits.initial.0 <= work.0 && limits.initial.1 <= work.1);
            }
        }
        assert_eq!(
            physical_limits((1920, 1080), (16, 40), 96),
            Some(Limits {
                initial: (1196, 800),
                minimum: (816, 600)
            })
        );
        assert_eq!(
            physical_limits((1920, 1080), (20, 50), 120),
            Some(Limits {
                initial: (1495, 1000),
                minimum: (1020, 750)
            })
        );
        assert_eq!(
            physical_limits((820, 510), (16, 40), 96),
            Some(Limits {
                initial: (820, 510),
                minimum: (816, 510)
            })
        );
        assert_eq!(physical_limits((100, 10), (16, 40), 96), None);
        assert_eq!(physical_limits((1920, 1080), (-1, 40), 96), None);
        assert_eq!(physical_limits((1920, 1080), (16, 40), 0), None);
    }
    #[test]
    fn secondary_origin_and_gtk_small_geometry_are_bounded() {
        assert_eq!(
            centered_frame((-1920, 40, 0, 1120), (1196, 800)),
            Some((-1558, 180))
        );
        assert_eq!(centered_frame((0, 0, 800, 510), (900, 510)), None);
        assert_eq!(
            centered_frame((i32::MIN, 0, i32::MAX, 510), (800, 510)),
            None
        );
        assert_eq!(
            gtk_monitor_limits((800, 600)),
            Some(Limits {
                initial: (768, 504),
                minimum: (768, 504)
            })
        );
        assert_eq!(gtk_monitor_limits((0, 600)), None);
    }
}
