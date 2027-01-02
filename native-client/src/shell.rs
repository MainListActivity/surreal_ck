//! Shared navigation. Real sessions and sample data supply different callbacks.
use crate::motion;
use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};
const GOLD: u32 = 0xffda46ff;
const GRAY: u32 = 0xf5f6f8ff;
const WHITE: u32 = 0xffffffff;
macro_rules! icon {
    ($name:literal) => {
        include_str!(concat!("../assets/icons/", $name, ".svg"))
    };
}
pub fn narrow() -> bool {
    window().width <= px(820.)
}
pub fn rail(
    selected: impl Fn() -> &'static str + Copy + 'static,
    go: impl Fn(&'static str) + Copy + 'static,
    unread: impl Fn() -> usize + Copy + 'static,
    account: impl IntoElement,
) -> impl IntoElement {
    let mut bar = view()
        .items_center()
        .gap(px(13.))
        .pt(px(18.))
        .pb(px(24.))
        .w(px(84.))
        .style_when(narrow, |s| {
            s.flex_row().w_full().justify_around().gap(px(0.)).py_1()
        })
        .bg(rgba(GRAY).to_hsla())
        .text_color(rgba(0x202127ff).to_hsla())
        .child(when(
            || !narrow(),
            move || {
                button()
                    .on_press(move || go("消息"))
                    .mb_4()
                    .child(motion::cat(46.))
            },
        ));
    for (name, asset) in [
        ("消息", icon!("message-circle-more")),
        ("会议", icon!("video")),
        ("通讯录", icon!("users")),
        ("文件", icon!("folder-closed")),
    ] {
        bar = bar.child(
            crate::low_window_probe!(name, button())
                .accessibility_label(crate::lang::known_a11y(name))
                .on_press(move || go(name))
                .w(|| px(crate::lang::navigation_button_width()))
                .style_when(narrow, |s| {
                    s.flex_1()
                        .max_w(|| px(crate::lang::navigation_button_width()))
                })
                .h(px(61.))
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .style_when(move || selected() == name, |s| s.bg(rgba(GOLD).to_hsla()))
                .hover(|s| s.opacity(0.85))
                .active(|s| s.scale(if reduce_motion() { 1. } else { 0.975 }))
                .transition()
                .duration(|| motion::duration(150.))
                .child(image(ImageSrc::svg_markup(asset)).w(px(24.)).h(px(24.)))
                .child(
                    crate::locale_label_probe!(name, text(crate::lang::known_label(name)))
                        .text_size(px(12.)),
                )
                .child(when(
                    move || name == "消息" && unread() > 0,
                    move || {
                        view()
                            .absolute()
                            .top(px(-3.))
                            .right(px(-2.))
                            .rounded_full()
                            .px_1()
                            .bg(rgba(0xfa5c57ff).to_hsla())
                            .child(
                                text(move || unread().to_string())
                                    .text_color(rgba(WHITE).to_hsla())
                                    .text_size(px(12.)),
                            )
                    },
                )),
        );
    }
    bar.child(when(|| !narrow(), || view().flex_1()))
        .child(
            crate::low_window_probe!("设置", button())
                .accessibility_label(crate::lang::known_a11y("设置"))
                .on_press(move || go("设置"))
                .w(|| px(if crate::lang::english() { 48. } else { 40. }))
                .h(px(40.))
                .rounded(px(12.))
                .items_center()
                .justify_center()
                .style_when(move || selected() == "设置", |s| s.bg(rgba(GOLD).to_hsla()))
                .transition_colors()
                .duration(|| motion::duration(150.))
                .child(
                    image(ImageSrc::svg_markup(icon!("settings")))
                        .w(px(20.))
                        .h(px(20.)),
                )
                .child(
                    crate::locale_label_probe!("设置", text(crate::lang::known_label("设置")))
                        .text_size(px(11.)),
                ),
        )
        .child(account)
}
