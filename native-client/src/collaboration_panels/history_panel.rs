use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{Presentation, model::Intent, parts::*};
use crate::collaboration_message::model::ReadPhase;

pub fn history(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let search = ui.intent_dispatch();
    let locate = ui.intent_dispatch();
    view()
        .gap(px(6.))
        .child(
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .px_3()
                .h(px(39.))
                .rounded(px(11.))
                .bg(rgb(SURFACE))
                .style_when(
                    move || !data.get().query.is_empty(),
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
                .child(glyph(Icon::Search, 17., "#838891"))
                .child(
                    input()
                        .value(move || data.get().query)
                        .on_change(move |value: &str| {
                            search(Intent::SearchHistory(value.to_owned()))
                        })
                        .placeholder("输入关键词")
                        .flex_1()
                        .text_size(px(14.)),
                ),
        )
        // A successful zero-result search is intentionally blank, matching P03.
        // Non-ready results have explicit status/retry in the common panel.
        .child(each(
            move || data.get().display_history(),
            |item| item.message_id.clone(),
            move |item, _| {
                let send = locate.clone();
                button()
                    .on_press(move || {
                        if data.get_untracked().history.phase == ReadPhase::Ready
                            && item.get_untracked().can_locate
                        {
                            send(Intent::LocateMessage(item.get_untracked().message_id));
                        }
                    })
                    .disabled(move || {
                        data.get().history.phase != ReadPhase::Ready || !item.get().can_locate
                    })
                    .w_full()
                    .items_center()
                    .p(px(10.))
                    .gap(px(9.))
                    .rounded(px(9.))
                    .hover(|s| s.bg(rgb(SURFACE)))
                    .child(
                        text(move || {
                            let message = item.get();
                            format!("{} · {}", message.sender.name, message.time_label)
                        })
                        .text_size(px(13.))
                        .line_height(px(20.))
                        .text_color(rgb(0x888c96)),
                    )
                    .child(
                        text(move || {
                            let message = item.get();
                            if message.body.is_empty() {
                                message.file_name.unwrap_or_default()
                            } else {
                                message.body
                            }
                        })
                        .text_size(px(15.))
                        .line_height(px(22.))
                        .w_full(),
                    )
            },
        ))
}
