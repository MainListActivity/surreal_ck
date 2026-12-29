use nsh_core::{element::ImageSrc, prelude::*};

use super::AssetResolver;

pub const INK: u32 = 0x202127;
pub const MUTED: u32 = 0x92959d;
pub const SURFACE: u32 = 0xf5f6f8;
pub const GOLD: u32 = 0xffda46;
pub const TINT: u32 = 0xfff6d3;

pub fn narrow() -> bool {
    window().width.0 <= 820.
}

#[derive(Clone, Copy)]
pub enum Icon {
    Search,
    Close,
    Pin,
    Mute,
    Folder,
    Chevron,
    Image,
    Paper,
    Download,
}

pub fn glyph(icon: Icon, size: f32, color: &str) -> impl IntoElement + use<> {
    let content: String = match icon {
        Icon::Search => return image(ImageSrc::svg_markup(&include_str!("../../assets/icons/search.svg").replace("#484c55", color))).w(px(size)).h(px(size)),
        Icon::Folder => return image(ImageSrc::svg_markup(&include_str!("../../assets/icons/folder-closed.svg").replace("#484c55", color))).w(px(size)).h(px(size)),
        Icon::Close => r#"<path d="M18 6 6 18M6 6l12 12"/>"#.into(),
        Icon::Pin => r#"<path d="M16 3a2 2 0 0 1 2 2v2l-2 2v4l4 2v2H4v-2l4-2V9L6 7V5a2 2 0 0 1 2-2Zm-4 14v5"/>"#.into(),
        Icon::Mute => r#"<path d="M18 11V8a6 6 0 0 0-6-6M6 8v5l-2 3h12M10 20h4M3 3l18 18"/>"#.into(),
        Icon::Chevron => r#"<path d="m9 6 6 6-6 6"/>"#.into(),
        Icon::Image => r#"<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m4 18 6-6 4 4 3-3 4 4"/>"#.into(),
        Icon::Paper => r#"<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 9h2m-2 4h8m-8 4h8"/>"#.into(),
        Icon::Download => r#"<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>"#.into(),
    };
    let markup = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">{content}</svg>"##
    );
    image(ImageSrc::svg_markup(&markup)).w(px(size)).h(px(size))
}

pub fn avatar(
    value: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
) -> impl IntoElement {
    let source = move || value().1.and_then(|key| resolve(&key));
    view()
        .w(px(42.))
        .h(px(42.))
        .rounded(px(13.44))
        .bg(rgb(TINT))
        .items_center()
        .justify_center()
        .child(when(
            move || source().is_some(),
            move || {
                image(move || source().unwrap_or_default())
                    .w(px(42.))
                    .h(px(42.))
                    .rounded(px(13.44))
            },
        ))
        .child(when(
            move || source().is_none(),
            move || {
                text(move || value().0.chars().take(1).collect::<String>())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(INK))
                    .text_size(px(18.))
            },
        ))
}

pub fn switch(value: impl Fn() -> Option<bool> + Copy + 'static) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .w(px(36.))
        .h(px(22.))
        .p(px(3.))
        .rounded_full()
        .bg(move || {
            rgb(if value() == Some(true) {
                GOLD
            } else {
                0xdddddd
            })
        })
        .child(when(move || value() == Some(true), || view().flex_1()))
        .child(
            view()
                .w(px(16.))
                .h(px(16.))
                .rounded_full()
                .bg(rgb(0xffffff)),
        )
        .child(when(move || value() != Some(true), || view().flex_1()))
}
