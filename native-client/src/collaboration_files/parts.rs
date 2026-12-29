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

pub fn rail_width() -> f32 {
    if window().width.0 <= 1140. { 72. } else { 84. }
}

pub fn page_padding() -> Points {
    px(window().width.0 * 0.05)
}

pub fn page_width() -> Points {
    let w = window().width.0;
    let rail = if narrow() { 0. } else { rail_width() };
    px((w - rail - w * 0.1).clamp(0., 720.))
}

#[derive(Clone, Copy)]
pub enum Icon {
    Chat,
    Video,
    Users,
    Folder,
    Settings,
    Search,
    Image,
    Paper,
    Download,
}

pub fn glyph(icon: Icon, size: f32, color: &str) -> impl IntoElement + use<> {
    let source: String = match icon {
        Icon::Chat => include_str!("../../assets/icons/message-circle-more.svg").into(),
        Icon::Video => include_str!("../../assets/icons/video.svg").into(),
        Icon::Users => include_str!("../../assets/icons/users.svg").into(),
        Icon::Folder => include_str!("../../assets/icons/folder-closed.svg").into(),
        Icon::Settings => include_str!("../../assets/icons/settings.svg").into(),
        Icon::Search => include_str!("../../assets/icons/search.svg").into(),
        Icon::Image => r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m4 18 6-6 4 4 3-3 4 4"/></svg>"##.to_owned(),
        Icon::Paper => r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 9h2m-2 4h8m-8 4h8"/></svg>"##.to_owned(),
        Icon::Download => r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>"##.to_owned(),
    };
    image(ImageSrc::svg_markup(&source.replace("#484c55", color)))
        .w(px(size))
        .h(px(size))
}

pub fn brand() -> impl IntoElement {
    image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
        .w(px(46.))
        .h(px(46.))
}

pub fn avatar(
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

pub fn preview_mark() -> impl IntoElement {
    view()
        .w_full()
        .h(px(22.))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .bg(rgb(0xffe7a2))
        .child(
            text("设计预览 · 合成数据 · 未连接真实文件")
                .text_size(px(12.))
                .line_height(px(16.))
                .font_weight(FontWeight::SEMIBOLD),
        )
}
