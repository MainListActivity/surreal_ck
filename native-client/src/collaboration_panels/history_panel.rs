use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{Presentation, model::Intent, parts::*};
use crate::collaboration_message::model::{Provenance, ReadPhase};

pub fn history(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let search = ui.intent_dispatch();
    let locate = ui.intent_dispatch();
    let more = ui.intent_dispatch();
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
                    when(
                        move || data.get().history_search_available,
                        move || {
                            let search = search.clone();
                            // Time visual probe control.
                            let control = input();
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            let control = if crate::local_time::visual_measure_enabled("输入关键词")
                            {
                                let reference = element_ref();
                                crate::local_time::visual_measure("输入关键词", reference);
                                control.element_ref(&reference)
                            } else {
                                control
                            };
                            // End time visual probe control.
                            control
                                .value(move || data.get().query)
                                .on_change(move |value: &str| {
                                    search(Intent::SearchHistory(value.to_owned()))
                                })
                                .placeholder(crate::lang::known_label("输入关键词"))
                                .flex_1()
                                .text_size(px(14.))
                        },
                    )
                    .otherwise(|| {
                        text(crate::lang::known_label("本机历史搜索暂未开通"))
                            .text_size(px(13.))
                            .text_color(rgb(MUTED))
                    }),
                ),
        )
        // The design example retains its genuinely empty reference. In
        // live mode, only a successful archive query is a confirmed no-match.
        .child(when(
            move || {
                let state = data.get();
                state.scope.provenance == Provenance::Live
                    && state.history_search_available
                    && state.query.trim().is_empty()
            },
            || {
                text(crate::lang::known_label(
                    "输入关键词，查找本机已保存的聊天记录。",
                ))
                .text_color(rgb(MUTED))
                .text_size(px(13.))
            },
        ))
        .child(when(
            move || {
                let state = data.get();
                state.scope.provenance == Provenance::Live
                    && state.history_search_available
                    && state.history_searched
                    && state.history.phase == ReadPhase::Ready
                    && !state.query.trim().is_empty()
                    && state.history_rows.is_empty()
            },
            || {
                text(crate::lang::known_label("未找到匹配的本机聊天记录。"))
                    .text_color(rgb(MUTED))
                    .text_size(px(13.))
            },
        ))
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
                            format!(
                                "{} · {}",
                                message.sender.name,
                                crate::local_time::display_unconfirmed(
                                    crate::lang::english() && message.time_at.is_some(),
                                    crate::local_time::display(message.time_at, message.time_label)
                                )
                            )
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
                    .child(when(
                        move || {
                            data.get().scope.provenance == Provenance::Live
                                && !item.get().can_locate
                        },
                        || {
                            text(crate::lang::known_label("不在当前显示范围内，暂不能定位。"))
                                .text_size(px(12.))
                                .text_color(rgb(MUTED))
                        },
                    ))
            },
        ))
        .child(when(
            move || {
                let state = data.get();
                state.scope.provenance == Provenance::Live
                    && state.history.phase == ReadPhase::Ready
                    && state.history_has_next
            },
            move || {
                let more = more.clone();
                button()
                    .on_press(move || more(Intent::LoadMoreHistory))
                    .w_full()
                    .h(px(44.))
                    .rounded(px(9.))
                    .bg(rgb(SURFACE))
                    .items_center()
                    .justify_center()
                    .child(text(crate::lang::known_label("加载更多")))
            },
        ))
}
