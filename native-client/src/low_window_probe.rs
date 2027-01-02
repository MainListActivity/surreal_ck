//! Geometry witness for the explicitly synthetic Linux low-window example.
use nsh_core::prelude::*;

pub fn enabled() -> bool {
    std::env::args().any(|arg| arg == "--low-window-fixture")
}

pub fn measure(label: &'static str, reference: ElementRef) {
    // This one explicitly synthetic group fixture needs fresh observations
    // even when a control retains exactly the same rectangle across a reply.
    // Every sample is a new real measure; other fixture logs remain unchanged.
    let group_fixture = std::env::args().any(|arg| {
        matches!(
            arg.as_str(),
            "--group-control-fixture" | "--group-reinvite-fixture"
        )
    });
    spawn(async move {
        let mut last = None;
        loop {
            timer(std::time::Duration::from_millis(150)).await;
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
                if group_fixture || last != Some(bounds) {
                    eprintln!(
                        "low-window:bounds:{label}:{:.0}x{:.0}:{:.2},{:.2},{:.2},{:.2}",
                        bounds.0, bounds.1, bounds.2, bounds.3, bounds.4, bounds.5
                    );
                    last = Some(bounds);
                }
            }
        }
    });
}
