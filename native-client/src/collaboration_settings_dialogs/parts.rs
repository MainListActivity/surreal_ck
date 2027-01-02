use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

pub const INK: u32 = 0x202127;
pub const SURFACE: u32 = 0xf5f6f8;
pub const MUTED: u32 = 0x777b85;

pub fn close_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
    ))
    .w(px(21.))
    .h(px(21.))
}

fn chevron() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>"##,
    ))
    .w(px(16.))
    .h(px(16.))
}

// Unknown or unavailable preferences are plain explanatory text, not a
// pretend disabled/off switch or a clickable preference.
pub fn information(name: &'static str, value: &'static str) -> impl IntoElement {
    view()
        .w_full()
        .h(px(42.))
        .flex_row()
        .items_center()
        .gap_2()
        .px(px(10.))
        .child(
            text(crate::lang::known_label(name))
                .text_size(px(14.))
                .line_height(px(21.)),
        )
        .child(view().flex_1())
        .child(
            text(crate::lang::known_label(value))
                .text_size(px(12.))
                .line_height(px(18.))
                .text_color(rgb(MUTED)),
        )
}

pub fn navigation(
    name: &'static str,
    with_brand: bool,
    open: impl Fn() + 'static,
) -> impl IntoElement {
    crate::low_window_probe!(name, button())
        .accessibility_label(crate::lang::known_a11y(name))
        .on_press(open)
        .w_full()
        .h(px(44.))
        .justify_end()
        .child(
            view()
                .w_full()
                .h(px(if with_brand { 44. } else { 41. }))
                .flex_row()
                .items_center()
                .gap_3()
                .px(px(10.))
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(when(
                    move || with_brand,
                    || {
                        image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
                            .w(px(24.))
                            .h(px(24.))
                    },
                ))
                .child(
                    text(crate::lang::known_label(name))
                        .text_size(px(14.))
                        .line_height(px(21.)),
                )
                .child(view().flex_1())
                .child(chevron()),
        )
}
