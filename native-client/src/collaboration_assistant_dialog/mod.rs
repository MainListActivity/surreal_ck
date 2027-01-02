//! Native D10 availability dialog. This presentation has no message reader,
//! AI request, credit balance, answer, draft editor, or sending operation.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

const INK: u32 = 0x202127;
const MUTED: u32 = 0x70737c;

pub(crate) fn screen(marker: bool, close: impl Fn() + 'static) -> impl IntoElement {
    let close = Rc::new(close);
    let escape = close.clone();
    // The modal owns Escape, including when the underlying composer retained
    // editing focus. Registration is removed with this dialog's owner.
    on_key_with(
        "escape",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| escape(),
    );
    let cancel = close.clone();
    let backdrop = close.clone();
    nsh_base::dialog()
        .on_cancel(move || cancel())
        .child(
            view()
                .flex_1()
                .child(when(move || marker, || view().h(px(22.))))
                .child(
                    view()
                        .flex_1()
                        .items_center()
                        .justify_center()
                        .bg(rgba(0x12162445).to_hsla())
                        .child(
                            button()
                                .absolute()
                                .left(px(0.))
                                .right(px(0.))
                                .top(px(0.))
                                .bottom(px(0.))
                                .accessibility_label(crate::lang::known_a11y("关闭问问吉吉背景"))
                                .on_press(move || backdrop()),
                        )
                        .child(
                            view()
                                .w(|| px((window().width.0 * 0.94).min(440.)))
                                .p(px(22.))
                                .gap(px(14.))
                                .rounded(px(18.))
                                .bg(rgb(0xffffff))
                                .text_color(rgb(INK))
                                .shadow([BoxShadow {
                                    offset_x: px(0.),
                                    offset_y: px(8.),
                                    blur: px(48.),
                                    spread: px(0.),
                                    color: rgba(0x19192126).into(),
                                    inset: false,
                                }])
                                .child(
                                    view()
                                        .h(px(44.))
                                        .mt(px(-5.))
                                        .mb(px(-5.))
                                        .flex_row()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            text(crate::lang::known_label("问问吉吉"))
                                                .text_size(px(17.))
                                                .line_height(px(25.))
                                                .font_weight(FontWeight::BOLD),
                                        )
                                        .child(
                                            crate::low_window_probe!("关闭问问吉吉", button())
                                                .accessibility_label(crate::lang::known_a11y("关闭问问吉吉"))
                                                .on_press(move || close())
                                                .w(px(44.))
                                                .h(px(44.))
                                                .mr(px(-5.))
                                                .items_center()
                                                .justify_center()
                                                .rounded(px(9.))
                                                .hover(|s| s.bg(rgb(0xf5f6f8)))
                                                .child(
                                                    image(ImageSrc::svg_markup(
                                                        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
                                                    ))
                                                    .w(px(21.))
                                                    .h(px(21.)),
                                                ),
                                        ),
                                )
                                .child(
                                    scroll()
                                        .keyboard_taps(KeyboardTaps::Handled)
                                        .max_h(|| {
                                            px((window().height.0 - keyboard_height().0 - 130.)
                                                .max(100.))
                                        })
                                        .child(content()),
                                ),
                        ),
                ),
        )
}

fn content() -> impl IntoElement {
    let mut content = view().gap(px(14.)).child(
        view()
            .p(px(26.))
            .gap(px(16.))
            .items_center()
            .child(
                image(ImageSrc::svg_markup(include_str!("../../assets/brand.svg")))
                    .w(px(60.))
                    .h(px(60.)),
            )
            .child(
                text(crate::lang::known_label("私聊 AI 暂未开通"))
                    .text_size(px(20.))
                    .line_height(px(28.))
                    .font_weight(FontWeight::BOLD),
            )
            .child(
                text(crate::lang::known_label(
                    "不会读取或上传聊天记录、扣额度、修改或发送草稿。下方仅为功能设想，不可操作。",
                ))
                .w_full()
                .text_size(px(13.))
                .line_height(px(19.5))
                .text_color(rgb(MUTED)),
            ),
    );
    for label in ["回顾最近的消息", "提取评审待办", "帮我起草回复"] {
        // Informational text, not a disabled façade for an executable action.
        content = content.child(
            view()
                .w_full()
                .min_h(px(41.))
                .px(px(10.))
                .justify_center()
                .child(
                    text(crate::lang::known_label(label))
                        .text_size(px(14.))
                        .line_height(px(21.))
                        .text_color(rgb(MUTED)),
                ),
        );
    }
    content
}
