use nsh_core::{element::ImageSrc, prelude::*};

pub const GOLD: u32 = 0xffda46;
pub const INK: u32 = 0x202127;
pub const SURFACE: u32 = 0xf5f6f8;
pub const SECONDARY: u32 = 0xf4f5f7;
pub const MUTED: u32 = 0x92959d;

pub type AssetResolver = fn(&str) -> Option<String>;

pub fn close_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
    ))
    .w(px(21.))
    .h(px(21.))
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub fn search_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        &include_str!("../../assets/icons/search.svg").replace("#484c55", "#838891"),
    ))
    .w(px(17.))
    .h(px(17.))
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub fn chat_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        &include_str!("../../assets/icons/message-circle-more.svg").replace("#484c55", "#202127"),
    ))
    .w(px(18.))
    .h(px(18.))
}

pub fn avatar(
    person: impl Fn() -> (String, Option<String>) + Copy + 'static,
    resolve: AssetResolver,
    size: f32,
) -> impl IntoElement {
    let source = move || person().1.and_then(|key| resolve(&key));
    let radius = size * 0.32;
    view()
        .w(px(size))
        .h(px(size))
        .rounded(px(radius))
        .items_center()
        .justify_center()
        .bg(rgb(0xfff6d3))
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
                text(move || person().0.chars().take(1).collect::<String>())
                    .text_size(px(size * 0.42))
                    .font_weight(FontWeight::SEMIBOLD)
            },
        ))
}
