//! Presentation of real instants in the device timezone. Never changes storage,
//! ordering, deadlines or transport. A local surface-only pulse updates visible
//! labels even when no messages, file receipts or other business data change.
use chrono::{DateTime, Local, Utc};
use nsh_core::prelude::*;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const UNCONFIRMED: &str = "时间未确认";
/// Localized presentation of a formatter result; real dates are unchanged.
pub fn display_unconfirmed(english: bool, label: String) -> String {
    if english && label == UNCONFIRMED {
        "Time unconfirmed".into()
    } else {
        label
    }
}

fn utc_instant(at: SystemTime) -> Option<DateTime<Utc>> {
    let (seconds, nanos) = match at.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => (
            i64::try_from(elapsed.as_secs()).ok()?,
            elapsed.subsec_nanos(),
        ),
        Err(error) => {
            let elapsed = error.duration();
            let seconds = i64::try_from(elapsed.as_secs()).ok()?.checked_neg()?;
            if elapsed.subsec_nanos() == 0 {
                (seconds, 0)
            } else {
                (
                    seconds.checked_sub(1)?,
                    1_000_000_000 - elapsed.subsec_nanos(),
                )
            }
        }
    };
    DateTime::from_timestamp(seconds, nanos)
}

fn format(at: SystemTime, pattern: &str) -> Option<String> {
    // Some platform timezone implementations fall back to UTC when no device
    // zone can be obtained. Do not present that fallback as confirmed local
    // time. The zone only validates availability; Local obtains the applicable
    // OS offset for the supplied instant (not today's offset).
    iana_time_zone::get_timezone().ok()?;
    let utc = utc_instant(at)?;
    Some(utc.with_timezone(&Local).format(pattern).to_string())
}

pub(crate) fn clock_label(at: SystemTime) -> String {
    format(at, "%H:%M").unwrap_or_else(|| UNCONFIRMED.into())
}

#[derive(Clone, Copy, Default)]
struct ClockPulse(u64);

#[derive(Clone, Copy, Default)]
struct ClockInstalled(bool);

/// Install once on the stable native surface owner. Only visible time bindings
/// subscribe. A resume or a late timer recomputes from the device again, not
/// from a cached offset. Never starts a service request or revises a receipt.
pub(crate) fn install_refresh() {
    let installed = global::<ClockInstalled>();
    if installed.get_untracked().0 {
        return;
    }
    installed.set(ClockInstalled(true));
    let pulse = global::<ClockPulse>();
    let refresh = move || pulse.update(|p| p.0 = p.0.wrapping_add(1));
    set_interval(Duration::from_secs(2), refresh);
    effect(move || {
        let _ = lifecycle();
        refresh();
    });
}

/// Subscribe a real text binding without coupling pure timestamp formatting
/// callers to a native surface (for example the legacy Message accessor).
pub(crate) fn observe() {
    let _ = global::<ClockPulse>().get();
}

/// Keep literal design fixtures unchanged. Authoritative labels use their
/// original instant, not the cached presentation string or the current offset.
pub fn display(at: Option<SystemTime>, literal: String) -> String {
    match at {
        Some(at) => {
            observe();
            clock_label(at)
        }
        None => literal,
    }
}

pub fn confirmed_label(at: SystemTime) -> String {
    observe();
    format(at, "%Y-%m-%d %H:%M").unwrap_or_else(|| UNCONFIRMED.into())
}

// Time visual probe: compile only for the explicitly labelled Linux demo,
// and measure only the four fixed real controls used by the X11 capture.
// No layout changes, user text, model mutations or service operations.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub fn visual_measure_enabled(label: &str) -> bool {
    std::env::args().any(|arg| arg == "--time-visual-fixture")
        && matches!(
            label,
            "查找聊天记录" | "会话详情" | "输入关键词" | "会话文件"
        )
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub fn visual_measure(label: &'static str, reference: ElementRef) {
    spawn(async move {
        let mut last = None;
        loop {
            timer(Duration::from_millis(250)).await;
            if let Some(found) = reference.measure().await {
                let viewport = window();
                let bounds = (
                    viewport.width.0,
                    viewport.height.0,
                    found.page.x.0,
                    found.page.y.0,
                    found.frame.size.width.0,
                    found.frame.size.height.0,
                );
                if last != Some(bounds) {
                    eprintln!(
                        "time-layout:bounds:{label}:{:.0}x{:.0}:{:.2},{:.2},{:.2},{:.2}",
                        bounds.0, bounds.1, bounds.2, bounds.3, bounds.4, bounds.5
                    );
                    last = Some(bounds);
                }
            }
        }
    });
}
// End time visual probe.

#[cfg(test)]
mod tests {
    use super::*;

    fn at(iso: &str) -> SystemTime {
        DateTime::parse_from_rfc3339(iso).unwrap().into()
    }

    #[test]
    fn instant_conversion_never_changes_original_or_pure_dates() {
        let original = at("2026-12-31T08:58:00Z");
        assert_eq!(utc_instant(original).unwrap().timestamp(), 1798707480);
        assert_eq!(
            utc_instant(original).unwrap().to_rfc3339(),
            "2026-12-31T08:58:00+00:00"
        );
        assert_eq!(
            utc_instant(UNIX_EPOCH - Duration::from_millis(500))
                .unwrap()
                .timestamp_millis(),
            -500
        );
        // Pure dates never enter this instant formatter.
        let date = chrono::NaiveDate::from_ymd_opt(2026, 12, 31).unwrap();
        assert_eq!(date.to_string(), "2026-12-31");
        assert!(!clock_label(original).contains("UTC"));
    }

    // Executed in separate processes with actual TZ, not concurrent mutation of
    // process-global environment. The Linux screenshot job also changes its
    // isolated runner's system timezone while the original view stays mounted.
    #[test]
    #[ignore = "requires an explicit device-timezone test process"]
    fn system_timezone_cases() {
        let case = std::env::var("JIJI_TEST_DEVICE_ZONE").expect("test zone must be explicit");
        let expected: &[(&str, &str)] = match case.as_str() {
            "America/Phoenix" => &[
                ("2026-12-31T08:58:00Z", "2026-12-31 01:58"),
                ("2026-12-31T02:00:00Z", "2026-12-30 19:00"),
                ("2026-07-01T12:00:00Z", "2026-07-01 05:00"),
            ],
            "Asia/Shanghai" => &[
                ("2026-12-31T08:58:00Z", "2026-12-31 16:58"),
                ("2026-12-31T02:00:00Z", "2026-12-31 10:00"),
                ("2026-07-01T12:00:00Z", "2026-07-01 20:00"),
            ],
            "America/New_York" => &[
                ("2026-12-31T08:58:00Z", "2026-12-31 03:58"),
                ("2026-07-01T12:00:00Z", "2026-07-01 08:00"),
                ("2026-03-08T06:59:00Z", "2026-03-08 01:59"),
                ("2026-03-08T07:00:00Z", "2026-03-08 03:00"),
                ("2026-11-01T05:59:00Z", "2026-11-01 01:59"),
                ("2026-11-01T06:00:00Z", "2026-11-01 01:00"),
            ],
            "UTC" => &[("2026-12-31T08:58:00Z", "2026-12-31 08:58")],
            _ => panic!("unknown device timezone test case"),
        };
        for (instant, wanted) in expected {
            let original = at(instant);
            assert_eq!(format(original, "%Y-%m-%d %H:%M").as_deref(), Some(*wanted));
            assert_eq!(clock_label(original), &wanted[11..]);
            assert_eq!(
                utc_instant(original).unwrap(),
                DateTime::parse_from_rfc3339(instant).unwrap()
            );
            eprintln!("local-time-witness:{case}:{instant}:{wanted}");
        }
    }
}
