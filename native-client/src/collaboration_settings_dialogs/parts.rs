use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

use super::model::Intent;

pub const GOLD: u32 = 0xffda46;
pub const INK: u32 = 0x202127;
pub const SURFACE: u32 = 0xf5f6f8;
pub const MUTED: u32 = 0x92959d;

pub fn close_icon() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
    ))
    .w(px(21.))
    .h(px(21.))
}

pub fn chevron() -> impl IntoElement {
    image(ImageSrc::svg_markup(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#202127" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>"##,
    ))
    .w(px(16.))
    .h(px(16.))
}

pub fn brand() -> impl IntoElement {
    image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
        .w(px(24.))
        .h(px(24.))
}

fn switch(value: impl Fn() -> Option<bool> + Copy + 'static) -> impl IntoElement {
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

pub fn preference(
    name: &'static str,
    value: impl Fn() -> Option<bool> + Copy + 'static,
    intent: impl Fn(bool) -> Intent + 'static,
    send: impl Fn(Intent) + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(name)
        .on_press(move || {
            if let Some(current) = value() {
                send(intent(!current));
            }
        })
        .disabled(move || value().is_none())
        .w_full()
        .h(px(42.))
        .flex_row()
        .items_center()
        .gap_3()
        .p(px(10.))
        .rounded(px(9.))
        .hover(|s| s.bg(rgb(SURFACE)))
        .child(text(name).text_size(px(14.)).line_height(px(21.)))
        .child(view().flex_1())
        .child(
            when(move || value().is_some(), move || switch(value))
                .otherwise(|| text("未确认").text_size(px(12.)).text_color(rgb(MUTED))),
        )
}
