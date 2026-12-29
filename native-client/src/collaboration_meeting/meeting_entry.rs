use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Provenance},
    parts::*,
};

pub fn meeting_entry(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let create = ui.intent_dispatch();
    let edit = ui.intent_dispatch();
    let join = ui.intent_dispatch();
    let placeholder = if data.get_untracked().scope.provenance == Provenance::Example {
        "输入 9 位会议号"
    } else {
        "输入会议号"
    };
    scroll().flex_1().child(
        view()
            .w_full()
            .items_center()
            .pt(page_padding)
            .pb(page_padding)
            .child(
                view()
                    .w(page_width)
                    .child(
                        view()
                            .h(px(36.))
                            .justify_center()
                            .mb(px(24.))
                            .translate_y(px(-2.))
                            .child(
                                text("会议")
                                    .text_size(px(24.))
                                    .line_height(px(36.))
                                    .font_weight(FontWeight::BOLD),
                            ),
                    )
                    .child(
                        view()
                            .w_full()
                            .h(px(192.))
                            .items_center()
                            .justify_center()
                            .gap(px(16.))
                            .mb(px(24.))
                            .rounded(px(18.))
                            .bg(rgb(0xfff8dc))
                            .child(glyph(Icon::Video, 38., "#202127"))
                            .child(
                                text("快速会议")
                                    .text_size(px(19.))
                                    .line_height(px(29.))
                                    .font_weight(FontWeight::SEMIBOLD),
                            )
                            .child(
                                button()
                                    .accessibility_label("发起会议")
                                    .on_press(move || {
                                        if data.get_untracked().can_start() {
                                            create(Intent::RequestCreatePrejoin);
                                        }
                                    })
                                    .disabled(move || !data.get().can_start())
                                    .disabled_style(|s| s.bg(rgb(0xffeca1)))
                                    .w(px(88.))
                                    .h(px(41.))
                                    .rounded(px(10.))
                                    .bg(rgb(GOLD))
                                    .items_center()
                                    .justify_center()
                                    .child(
                                        text("发起会议")
                                            .text_size(px(14.))
                                            .text_color(move || {
                                                rgb(if data.get().can_start() {
                                                    INK
                                                } else {
                                                    0x909093
                                                })
                                            }),
                                    ),
                            ),
                    )
                    .child(
                        view().h(px(25.)).justify_center().mb(px(12.)).child(
                            text("加入会议")
                                .text_size(px(17.))
                                .line_height(px(25.))
                                .font_weight(FontWeight::BOLD),
                        ),
                    )
                    .child(
                        view()
                            .flex_row()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                view()
                                    .flex_row()
                                    .items_center()
                                    .flex_1()
                                    .min_w(px(0.))
                                    .h(px(41.))
                                    .px(px(16.))
                                    .rounded(px(10.))
                                    .bg(rgb(0xf4f5f7))
                                    .style_when(
                                        move || data.get().code_editing,
                                        |s| {
                                            s.shadow([BoxShadow {
                                                offset_x: px(0.),
                                                offset_y: px(0.),
                                                blur: px(0.),
                                                spread: px(1.),
                                                color: rgba(0xe3bd3bff).into(),
                                                inset: false,
                                            }])
                                        },
                                    )
                                    .child(
                                        input()
                                            .value(move || data.get().draft)
                                            .on_change(move |value: &str| {
                                                edit(Intent::ChangeCode(value.to_owned()))
                                            })
                                            .placeholder(placeholder)
                                            .flex_1()
                                            .text_size(px(14.))
                                            .text_color(rgb(INK)),
                                    ),
                            )
                            .child(
                                button()
                                    .accessibility_label("加入会议（进入会前检查）")
                                    .on_press(move || {
                                        let current = data.get_untracked();
                                        if current.can_join() {
                                            join(Intent::RequestJoinPrejoin {
                                                draft: current.draft,
                                            });
                                        }
                                    })
                                    .disabled(move || !data.get().can_join())
                                    .disabled_style(|s| s.bg(rgb(0xffeca1)))
                                    .w(px(60.))
                                    .h(px(41.))
                                    .rounded(px(10.))
                                    .bg(move || {
                                        rgb(if data.get().can_join() { GOLD } else { 0xffeca1 })
                                    })
                                    .items_center()
                                    .justify_center()
                                    .child(
                                        text("加入")
                                            .text_size(px(14.))
                                            .text_color(move || {
                                                rgb(if data.get().can_join() {
                                                    INK
                                                } else {
                                                    0x909093
                                                })
                                            }),
                                    ),
                            ),
                    )
                    .child(when(
                        move || data.get().capability_label().is_some(),
                        move || {
                            text(move || data.get().capability_label().unwrap_or_default())
                                .text_size(px(13.))
                                .text_color(rgb(MUTED))
                                .mt(px(12.))
                        },
                    )),
            ),
    )
}
