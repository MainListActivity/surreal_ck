// PhoneOff geometry from the matching, lockfile-pinned @lucide/svelte 1.17.0.
// ISC License — Copyright (c) 2026 Lucide Icons and Contributors
// Permission to use, copy, modify, and/or distribute this software for any
// purpose with or without fee is hereby granted, provided that the above
// copyright notice and this permission notice appear in all copies.
// THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
// WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
// MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
// ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
// WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
// ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
// OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

use nsh_core::{element::ImageSrc, prelude::*};

pub const GOLD: u32 = 0xffda46;
pub const SECONDARY: u32 = 0xf4f5f7;
pub const SURFACE: u32 = 0xf5f6f8;
pub const INK: u32 = 0x202127;
pub const MUTED: u32 = 0x92959d;
pub const LEAVE: u32 = 0xee5757;

pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone, Copy)]
pub enum Icon {
    Close,
    Microphone,
    MicrophoneOff,
    Camera,
    CameraOff,
    Leave,
}

pub fn glyph(kind: Icon, size: f32, color: &str) -> impl IntoElement + use<> {
    // Simple line icons; none of these draws a real device or reads media.
    let paths = match kind {
        Icon::Close => r#"<path d="M18 6 6 18M6 6l12 12"/>"#,
        Icon::Microphone => {
            r#"<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3"/>"#
        }
        Icon::MicrophoneOff => {
            r#"<path d="m2 2 20 20M9 9v3a3 3 0 0 0 5.1 2.1M9 5a3 3 0 0 1 6 0v3M5 10v2a7 7 0 0 0 12 4.9M19 10v2c0 .7-.1 1.4-.3 2M12 19v3"/>"#
        }
        Icon::Camera => {
            r#"<path d="m16 13 5 3.5V7.5L16 11"/><rect x="2" y="6" width="14" height="12" rx="2"/>"#
        }
        Icon::CameraOff => {
            r#"<path d="m2 2 20 20M10 6h4a2 2 0 0 1 2 2v2l5-3.5v10L18 14M2 8v8a2 2 0 0 0 2 2h10"/>"#
        }
        Icon::Leave => {
            r#"<path d="M10.1 13.9a14 14 0 0 0 3.732 2.668 1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2 18 18 0 0 1-12.728-5.272"/><path d="M22 2 2 22"/><path d="M4.76 13.582A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 .244.473"/>"#
        }
    };
    let stroke = if matches!(kind, Icon::Leave) {
        2.0
    } else {
        1.75
    };
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="{stroke}" stroke-linecap="round" stroke-linejoin="round">{paths}</svg>"##
    );
    image(ImageSrc::svg_markup(&svg)).w(px(size)).h(px(size))
}

pub fn avatar(
    value: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
) -> impl IntoElement {
    let source = move || value().1.and_then(|key| resolve(&key));
    view()
        .w(px(88.))
        .h(px(88.))
        .rounded(px(28.16))
        .bg(rgb(0xfff6d3))
        .items_center()
        .justify_center()
        .child(when(
            move || source().is_some(),
            move || {
                image(move || source().unwrap_or_default())
                    .w(px(88.))
                    .h(px(88.))
                    .rounded(px(28.16))
            },
        ))
        .child(when(
            move || source().is_none(),
            move || {
                text(move || value().0.chars().take(1).collect::<String>())
                    .text_size(px(30.))
                    .text_color(rgb(INK))
            },
        ))
}
