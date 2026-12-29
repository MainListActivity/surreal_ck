use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

pub const GOLD: u32 = 0xffda46;
pub const INK: u32 = 0x202127;
pub const SURFACE: u32 = 0xf5f6f8;

pub fn width(wide: bool) -> Points {
    px((window().width.0 * 0.94).min(if wide { 760. } else { 440. }))
}

pub fn close_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
    ))
    .w(px(21.))
    .h(px(21.))
}

pub fn download_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>"##,
    ))
    .w(px(16.))
    .h(px(16.))
}

pub fn heading(
    title: impl Fn() -> String + 'static,
    close: impl Fn() + 'static,
) -> impl IntoElement {
    view()
        .h(px(34.))
        .flex_row()
        .items_center()
        .justify_between()
        .child(
            text(title)
                .text_size(px(17.))
                .line_height(px(25.))
                .font_weight(FontWeight::BOLD),
        )
        .child(
            button()
                .accessibility_label("关闭")
                .on_press(close)
                .w(px(34.))
                .h(px(34.))
                .items_center()
                .justify_center()
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(close_icon()),
        )
}
