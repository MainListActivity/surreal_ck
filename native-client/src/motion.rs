//! Shared by both roots. No account state or preview fixtures.
use nsh_core::{element::ImageSrc, prelude::*};
use std::time::Duration;

pub fn sessions_width() -> Points {
    px((window().width.0 * 0.24).clamp(300., 372.))
}

pub fn duration(ms: f32) -> f32 {
    if reduce_motion() { 0. } else { ms }
}

// Track elapsed engine time, not frame counts. A suspended window catches up
// on the next frame, and NSH drops the callbacks when the owning row unmounts.
pub fn tween(ms: f32, apply: impl Fn(f32) -> bool + Copy + 'static) {
    fn step(start: nsh_core::time::Instant, ms: f32, apply: impl Fn(f32) -> bool + Copy + 'static) {
        request_animation_frame(move |now| {
            let t = if reduce_motion() {
                1.
            } else {
                (now.saturating_duration_since(start).as_secs_f32() * 1000. / ms).min(1.)
            };
            if apply(t) && t < 1. {
                step(start, ms, apply);
            }
        });
    }
    if reduce_motion() {
        apply(1.);
    } else {
        step(nsh_core::time::now(), ms, apply);
    }
}

pub fn appear(ms: f32) -> View {
    let progress = signal(0f32);
    tween(ms, move |t| {
        progress.set(1. - (1. - t).powi(2));
        true
    });
    view()
        .opacity(move || progress.get())
        .translate_y(move || DefiniteLength::from(px(6. * (1. - progress.get()))))
}

// The SVG eyes are centred on y=25. Keep the face still while the lids close.
fn eyes(scale: f32) -> ImageSrc {
    let svg = include_str!("../assets/brand.svg");
    ImageSrc::svg_markup(&svg.replace(
        "class=\"eyes\"",
        &format!(
            "transform=\"translate(0 {}) scale(1 {scale})\"",
            25. * (1. - scale)
        ),
    ))
}

pub fn cat(size: f32) -> impl IntoElement {
    let frame = signal(0usize);
    let frames = [eyes(1.), eyes(0.7), eyes(0.4), eyes(0.1)];
    let blink = move || {
        if !reduce_motion() {
            for (i, step) in [1, 2, 3, 2, 1, 0].into_iter().enumerate() {
                set_timeout(Duration::from_millis(40 * (i as u64 + 1)), move || {
                    frame.set(step)
                });
            }
        }
    };
    set_timeout(Duration::from_millis(5640), move || {
        blink();
        set_interval(Duration::from_secs(6), blink);
    });
    image(move || frames[if reduce_motion() { 0 } else { frame.get() }].clone())
        .test_id("brand-cat")
        .w(px(size))
        .h(px(size))
        .hover(|s| {
            s.rotate(radians(if reduce_motion() {
                0.
            } else {
                -10f32.to_radians()
            }))
        })
        .transition_transform()
        .duration(|| duration(250.))
}
