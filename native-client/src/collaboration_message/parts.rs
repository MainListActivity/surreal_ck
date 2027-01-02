use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

use super::{
    AssetResolver, Presentation,
    model::{Intent, Provenance, ScreenData},
};

pub const INK: u32 = 0x202127;
pub const MUTED: u32 = 0x92959d;
pub const LINE: u32 = 0xeaeaec;
pub const GOLD: u32 = 0xffda46;
pub const TINT: u32 = 0xfff6d3;
pub const SURFACE: u32 = 0xf5f6f8;

pub fn narrow() -> bool {
    window().width.0 <= 820.
}

// A landscape desktop can be narrower than the phone breakpoint. Keep its
// navigation beside the current pane; portrait/phone behavior is unchanged.
pub fn landscape_desktop() -> bool {
    cfg!(feature = "desktop") && window().width.0 >= window().height.0
}

pub fn tiny_desktop() -> bool {
    landscape_desktop() && (window().width.0 < 360. || window().height.0 < 260.)
}

pub fn desktop_rail(data: Signal<ScreenData>) -> bool {
    !narrow() || (data.get().scope.provenance == Provenance::Live && landscape_desktop())
}

pub const PREVIEW_BAR_HEIGHT: f32 = 22.;

pub fn content_height(data: Signal<ScreenData>) -> f32 {
    let reserved = if data.get().scope.provenance == Provenance::Example {
        PREVIEW_BAR_HEIGHT
    } else {
        0.
    };
    (window().height.0 - reserved).max(0.)
}

pub fn compact(data: Signal<ScreenData>) -> bool {
    window().width.0 <= 1140. || content_height(data) <= 850.
}

pub fn gutter() -> Points {
    let width = window().width.0;
    px(if tiny_desktop() {
        6.
    } else if width <= 820. {
        14.
    } else if width <= 1140. {
        18.
    } else {
        (width * 0.026).clamp(24., 48.)
    })
}

#[derive(Clone, Copy)]
pub enum Icon {
    Chat,
    Video,
    Users,
    Folder,
    Settings,
    Search,
    Plus,
    Back,
    Phone,
    More,
    Pin,
    Mute,
    Notice,
    Chevron,
    Download,
    Paper,
    Picture,
    Attach,
    Smile,
    Mention,
    Send,
    Down,
    Expand,
}

fn icon_markup(icon: Icon) -> String {
    let path = match icon {
        Icon::Chat => return include_str!("../../assets/icons/message-circle-more.svg").into(),
        Icon::Video => return include_str!("../../assets/icons/video.svg").into(),
        Icon::Users => return include_str!("../../assets/icons/users.svg").into(),
        Icon::Folder => return include_str!("../../assets/icons/folder-closed.svg").into(),
        Icon::Settings => return include_str!("../../assets/icons/settings.svg").into(),
        Icon::Search => return include_str!("../../assets/icons/search.svg").into(),
        Icon::Expand => return include_str!("../../assets/icons/maximize-2.svg").into(),
        Icon::Plus => r#"<path d="M12 5v14M5 12h14"/>"#,
        Icon::Back => r#"<path d="m12 5-7 7 7 7M5 12h14"/>"#,
        Icon::Phone => {
            r#"<path d="M7 3H4c-1 0-2 1-2 2 0 9 8 17 17 17 1 0 2-1 2-2v-3l-5-2-2 3c-4-1-7-4-8-8l3-2Z"/>"#
        }
        Icon::More => {
            r#"<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>"#
        }
        Icon::Pin => {
            r##"<path d="m15 4 5 5-4 2-2 5-2 2-6-6 2-2 5-2 2-4Z" fill="#484c55"/><path d="M9 15l-5 5"/>"##
        }
        Icon::Mute => r#"<path d="M18 11V8a6 6 0 0 0-6-6M6 8v5l-2 3h12M10 20h4M3 3l18 18"/>"#,
        Icon::Notice => r#"<path d="m3 10 5-2 11-4v14L8 14l-5-2Zm5 4 2 6h3l-2-5"/>"#,
        Icon::Chevron => r#"<path d="m9 6 6 6-6 6"/>"#,
        Icon::Download => r#"<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>"#,
        Icon::Paper => {
            r#"<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 9h2m-2 4h8m-8 4h8"/>"#
        }
        Icon::Picture => {
            r#"<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m4 18 6-6 4 4 3-3 4 4"/>"#
        }
        Icon::Attach => {
            r#"<path d="m16 5-9 9a3 3 0 0 0 4 4l9-9a5 5 0 0 0-7-7L3 12a7 7 0 0 0 10 10l8-8"/>"#
        }
        Icon::Smile => {
            r#"<circle cx="12" cy="12" r="9"/><path d="M8 14c2 3 6 3 8 0M9 9h.1M15 9h.1"/>"#
        }
        Icon::Mention => {
            r#"<circle cx="12" cy="12" r="4"/><path d="M16 8v7a2 2 0 0 0 4 0v-3a8 8 0 1 0-4 7"/>"#
        }
        Icon::Send => r#"<path d="m3 10 18-7-7 18-3-8-8-3Z M11 13l10-10"/>"#,
        Icon::Down => r#"<path d="m6 9 6 6 6-6"/>"#,
    };
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">{path}</svg>"##
    )
}

pub fn glyph(icon: Icon, size: f32) -> impl IntoElement {
    glyph_tint(icon, size, "#484c55")
}

pub fn glyph_tint(icon: Icon, size: f32, color: &str) -> impl IntoElement + use<> {
    image(ImageSrc::svg_markup(
        &icon_markup(icon).replace("#484c55", color),
    ))
    .w(px(size))
    .h(px(size))
}

pub fn brand(size: f32) -> impl IntoElement {
    image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
        .w(px(size))
        .h(px(size))
}

pub fn icon_button(
    label: &'static str,
    icon: Icon,
    ui: &Presentation,
    intent: Intent,
) -> impl IntoElement {
    icon_control(label, icon, ui, intent, 34.)
}

pub fn tool_button(
    label: &'static str,
    icon: Icon,
    ui: &Presentation,
    intent: Intent,
) -> impl IntoElement {
    icon_control(label, icon, ui, intent, 29.)
}

fn icon_control(
    label: &'static str,
    icon: Icon,
    ui: &Presentation,
    intent: Intent,
    mobile_width: f32,
) -> impl IntoElement {
    let send = ui.intent_dispatch();
    // Time visual probe control.
    let control = button();
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    let control = if crate::local_time::visual_measure_enabled(label) {
        let reference = element_ref();
        crate::local_time::visual_measure(label, reference);
        control.element_ref(&reference)
    } else {
        control
    };
    // End time visual probe control.
    let control = crate::low_window_probe!(label, control);
    control
        .accessibility_label(crate::lang::known_a11y(label))
        .on_press(move || send(intent.clone()))
        .items_center()
        .justify_center()
        .w(move || px(if narrow() { mobile_width } else { 34. }))
        .h(px(34.))
        .rounded(px(9.))
        .hover(|s| s.bg(rgb(SURFACE)))
        .child(glyph(
            icon,
            if matches!(icon, Icon::Expand) {
                17.
            } else {
                20.
            },
        ))
}

pub fn badge(value: impl Fn() -> String + 'static) -> impl IntoElement {
    view()
        .items_center()
        .justify_center()
        .min_w(px(16.))
        .h(px(16.))
        .px_1()
        .rounded_full()
        .bg(rgb(0xfa5c57))
        .child(
            text(value)
                .text_color(rgb(0xffffff))
                .text_size(px(11.))
                .font_weight(FontWeight::SEMIBOLD),
        )
}

/// The renderer never converts a user-supplied path or URL into an image.
/// The host supplies any image source for an already-authorized opaque key.
pub fn avatar(
    value: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
    size: f32,
) -> impl IntoElement {
    avatar_with_radius(value, resolve, size, size * 0.32)
}

pub fn avatar_circle(
    value: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
    size: f32,
) -> impl IntoElement {
    avatar_with_radius(value, resolve, size, size * 0.5)
}

fn avatar_with_radius(
    value: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
    size: f32,
    radius: f32,
) -> impl IntoElement {
    let source = move || value().1.and_then(|key| resolve(&key));
    view()
        .w(px(size))
        .h(px(size))
        .rounded(px(radius))
        .bg(rgb(TINT))
        .items_center()
        .justify_center()
        .child(when(
            move || source().is_some(),
            move || {
                image(move || source().unwrap_or_default())
                    .w(px(size))
                    .h(px(size))
                    .rounded(px(radius))
            },
        ))
        .child(when(
            move || source().is_none(),
            move || {
                text(move || value().0.chars().take(1).collect::<String>())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(INK))
                    .text_size(px(size * 0.42))
            },
        ))
}

pub fn preview_mark() -> impl IntoElement {
    view()
        .w_full()
        .h(px(PREVIEW_BAR_HEIGHT))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .bg(rgb(0xffe7a2))
        .child(
            text("设计预览 · 合成数据 · 未连接真实会话")
                .text_size(px(12.))
                .line_height(px(16.))
                .font_weight(FontWeight::SEMIBOLD),
        )
}
