use nsh_core::{element::ImageSrc, prelude::*};

pub const INK: u32 = 0x202127;
pub const MUTED: u32 = 0x92959d;
pub const SURFACE: u32 = 0xf5f6f8;
pub const GOLD: u32 = 0xffda46;

pub fn brand() -> impl IntoElement {
    image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
        .w(px(60.))
        .h(px(60.))
}

pub fn close_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
    )).w(px(21.)).h(px(21.))
}

pub fn arrow() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M7 7h10v10"/></svg>"##,
    )).w(px(17.)).h(px(17.))
}
