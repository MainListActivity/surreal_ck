use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation, empty_state,
    model::{Filter, Intent, Provenance, ReadPhase, ReadTarget, Tool},
    parts::*,
};

fn filter_button(ui: &Presentation, value: Filter, title: &'static str) -> impl IntoElement {
    let data = ui.data;
    let dispatch = ui.intent_dispatch();
    crate::locale_control_probe!(
        if value == Filter::Group {
            "locale-legacy-group-filter"
        } else {
            "locale-other-filter"
        },
        button()
    )
    .accessibility_label(move || {
        Some(SharedString::from(
            if value == Filter::Group && data.get().scope.provenance == Provenance::Live {
                crate::lang::known("在线群聊")
            } else {
                crate::lang::known(title)
            },
        ))
    })
    .on_press(move || dispatch(Intent::SelectFilter(value)))
    .rounded(px(9.))
    .min_w(px(53.))
    .px_3()
    .h(px(30.))
    .style_when(
        move || data.get().scope.provenance == Provenance::Live && tiny_desktop(),
        |style| style.min_w(px(0.)).px_1(),
    )
    .items_center()
    .justify_center()
    .bg(move || {
        if data.get().filter == value {
            rgb(0xffefaa)
        } else {
            rgb(0xffffff)
        }
    })
    .child(
        text(move || {
            let state = data.get();
            if value == Filter::Group && state.scope.provenance == Provenance::Live {
                crate::lang::known("在线群聊").to_owned()
            } else if value == Filter::Unread && state.scope.provenance == Provenance::Live {
                state.unread_total().map_or_else(
                    || crate::lang::known(title).to_owned(),
                    |count| format!("{} {count}", crate::lang::known(title)),
                )
            } else {
                crate::lang::known(title).to_owned()
            }
        })
        .text_size(px(13.))
        .text_color(rgb(0x686c75))
        .style_when(
            move || data.get().filter == value,
            |s| {
                s.text_color(rgb(0x2e291f))
                    .font_weight(FontWeight::SEMIBOLD)
            },
        ),
    )
}

pub fn list(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let resolver = ui.resolve_asset;
    let dispatch = ui.intent_dispatch();
    let row_dispatch = ui.intent_dispatch();
    let new_dispatch = ui.intent_dispatch();
    let parallel_dispatch = ui.intent_dispatch();
    let failure_dispatch = ui.intent_dispatch();
    let retry_dispatch = ui.intent_dispatch();
    let live = move || data.get().scope.provenance == Provenance::Live;
    let tiny = move || live() && tiny_desktop();
    let group_entry = ui.group_entry.clone();
    let list_scroll = crate::low_window_probe!("session-scroll", scroll())
        .flex_1()
        .min_h(px(0.))
        .px(move || px(if tiny() { 3. } else { 11. }));
    crate::low_window_probe!("session-list", view())
        .flex_1()
        .min_h(px(0.))
        .min_w(px(0.))
        .bg(rgb(0xffffff))
        .child(
            view()
                .flex_row()
                .items_center()
                .justify_between()
                .h(move || {
                    px(if tiny() {
                        36.
                    } else if compact(data) {
                        65.
                    } else {
                        78.
                    })
                })
                .px(move || px(if tiny() { 4. } else { 22. }))
                .child(
                    text(crate::lang::known_label("消息"))
                        .text_size(px(24.))
                        .font_weight(FontWeight::BOLD),
                )
                .child(group_entry.map(|entry| {
                    let label = entry.label.clone();
                    let action = entry.open.clone();
                    let enabled = entry.enabled.clone();
                    crate::locale_control_probe!("locale-group-entry", button())
                        .disabled(move || !enabled())
                        .on_press(move || action())
                        .accessibility_label(move || Some(SharedString::from(label())))
                        .min_h(px(30.))
                        .px_2()
                        .rounded(px(9.))
                        .bg(rgb(TINT))
                        .items_center()
                        .justify_center()
                        .child(text(move || (entry.label)()).text_size(px(12.)).truncate())
                }))
                .child(
                    crate::low_window_probe!("新建会话", button())
                        .on_press(move || new_dispatch(Intent::OpenTool(Tool::NewConversation)))
                        .accessibility_label(crate::lang::known_a11y("新建会话"))
                        .w(px(30.))
                        .h(px(30.))
                        .rounded(px(9.))
                        .bg(rgb(0xf3f4f6))
                        .items_center()
                        .justify_center()
                        .child(glyph(Icon::Plus, 21.)),
                ),
        )
        .child(
            crate::locale_control_probe!("locale-search-unavailable-bar", view())
                .flex_row()
                .items_center()
                .gap_2()
                .mx(px(19.))
                .px_3()
                .h(px(39.))
                .style_when(tiny, |style| style.mx(px(4.)).px_1().gap_1())
                .rounded(px(11.))
                .bg(rgb(SURFACE))
                .child(glyph_tint(Icon::Search, 17., "#838891"))
                .child(
                    when(
                        move || data.get().scope.provenance == Provenance::Live,
                        || {
                            crate::locale_control_probe!(
                                "locale-search-unavailable-label",
                                text(crate::lang::known_label("跨会话历史搜索未开通"))
                            )
                            .flex_1()
                            .min_w(px(0.))
                            .style_when(tiny_desktop, |style| style.truncate())
                            .text_size(px(14.))
                            .text_color(rgb(MUTED))
                        },
                    )
                    .otherwise(move || {
                        let dispatch = dispatch.clone();
                        input()
                            .value(move || data.get().query)
                            .on_change(move |value: &str| {
                                dispatch(Intent::Search(value.to_owned()))
                            })
                            .placeholder(crate::lang::known_label("搜索"))
                            .flex_1()
                            .text_size(px(14.))
                    }),
                )
                .child(text("⌘ K").text_size(px(11.)).text_color(rgb(MUTED))),
        )
        .child(
            view()
                .flex_row()
                .gap(px(6.))
                .mx(px(19.))
                .pt(px(17.))
                .pb(px(12.))
                .style_when(tiny, |style| {
                    style
                        .flex_wrap()
                        .mx(px(4.))
                        .gap(px(3.))
                        .pt(px(4.))
                        .pb(px(4.))
                })
                .child(filter_button(&ui, Filter::All, "全部"))
                .child(filter_button(&ui, Filter::Unread, "未读"))
                .child(filter_button(&ui, Filter::Group, "群聊")),
        )
        .child(when(
            move || data.get().list_phase != ReadPhase::Ready && !data.get().visible().is_empty(),
            move || {
                let retry_dispatch = retry_dispatch.clone();
                view()
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .py_1()
                    .child(
                        text(crate::lang::known_label(
                            "显示上次读取的会话 · 可能不是最新",
                        ))
                        .flex_1()
                        .text_size(px(12.))
                        .text_color(rgb(MUTED)),
                    )
                    .child(when(
                        move || {
                            let s = data.get();
                            s.list_phase == ReadPhase::Failed && !s.parallel_mode
                        },
                        move || {
                            let send = retry_dispatch.clone();
                            button()
                                .on_press(move || {
                                    send(Intent::RetryRead(ReadTarget::Conversations))
                                })
                                .px_2()
                                .py_1()
                                .rounded(px(8.))
                                .bg(rgb(TINT))
                                .child(text(crate::lang::known_label("重试")).text_size(px(12.)))
                        },
                    ))
            },
        ))
        .child(when(
            move || data.get().visible().is_empty(),
            move || {
                empty_state::message(
                    move || crate::lang::known(data.get().list_empty_label()).to_owned(),
                    move || {
                        let s = data.get();
                        s.list_phase == ReadPhase::Failed && !s.parallel_mode
                    },
                    ReadTarget::Conversations,
                    ui.clone(),
                )
            },
        ))
        .child(when(
            move || {
                let s = data.get();
                s.parallel_mode && s.list_phase == ReadPhase::Failed
            },
            move || {
                let send = failure_dispatch.clone();
                button()
                    .on_press(move || send(Intent::OpenTool(Tool::ParallelMode)))
                    .h(px(44.))
                    .mx(px(19.))
                    .rounded(px(9.))
                    .items_center()
                    .justify_center()
                    .bg(rgb(TINT))
                    .child(text(crate::lang::known_label("检查连接设置")).text_size(px(13.)))
            },
        ))
        .child(when(
            move || {
                let state = data.get();
                state.scope.provenance == Provenance::Live
                    && state.filter == Filter::Group
                    && state.visible().is_empty()
                    && !(state.parallel_mode && state.list_phase == ReadPhase::Failed)
            },
            move || {
                let send = parallel_dispatch.clone();
                crate::locale_control_probe!("locale-legacy-settings-entry", button())
                    .on_press(move || send(Intent::OpenTool(Tool::ParallelMode)))
                    .h(px(44.))
                    .mx(px(19.))
                    .rounded(px(9.))
                    .items_center()
                    .justify_center()
                    .bg(rgb(TINT))
                    .child(text(crate::lang::known_label("在线群聊连接设置")).text_size(px(13.)))
            },
        ))
        .child(list_scroll.child(each(
            move || data.get().visible(),
            |entry| entry.id.clone(),
            move |entry, _| {
                let send = row_dispatch.clone();
                let title = crate::low_window_probe!(
                    if entry.get_untracked().kind == super::model::ConversationKind::Group {
                        "group-list-title"
                    } else {
                        "direct-list-title"
                    },
                    text(move || entry.get().title)
                );
                let time = move || {
                    crate::low_window_probe!(
                        if entry.get_untracked().kind == super::model::ConversationKind::Group {
                            "group-list-time"
                        } else {
                            "direct-list-time"
                        },
                        text(move || {
                            let row = entry.get();
                            crate::local_time::display_unconfirmed(
                                crate::lang::english() && row.time_at.is_some(),
                                crate::local_time::display(row.time_at, row.time_label),
                            )
                        })
                    )
                };
                button()
                    .accessibility_label(move || {
                        Some(SharedString::from(format!(
                            "{} {}",
                            crate::lang::copy("打开会话", "Open conversation"),
                            entry.get().title
                        )))
                    })
                    .on_press(move || send(Intent::OpenConversation(entry.get_untracked().id)))
                    .flex_row()
                    .items_center()
                    .gap_3()
                    .px_3()
                    .py(move || px(if compact(data) { 11. } else { 14. }))
                    .h(move || {
                        px(if tiny() {
                            76.
                        } else if compact(data) {
                            69.
                        } else {
                            75.
                        })
                    })
                    .style_when(tiny, |style| style.gap(px(4.)).px_1().py_1())
                    .mb(px(3.))
                    .rounded(px(13.))
                    .bg(move || {
                        if data.get().selected_id.as_ref() == Some(&entry.get().id) {
                            rgb(TINT)
                        } else {
                            rgb(0xffffff)
                        }
                    })
                    .hover(|s| s.bg(rgb(SURFACE)))
                    .child(
                        when(tiny, move || {
                            avatar(
                                move || {
                                    let item = entry.get();
                                    (item.title, item.picture)
                                },
                                resolver,
                                24.,
                            )
                        })
                        .otherwise(move || {
                            avatar(
                                move || {
                                    let item = entry.get();
                                    (item.title, item.picture)
                                },
                                resolver,
                                46.,
                            )
                        }),
                    )
                    .child(
                        view()
                            .flex_1()
                            .min_w(px(0.))
                            .gap_1()
                            .child(
                                view()
                                    .flex_row()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        title
                                            .style_when(live, |style| style.flex_1())
                                            .min_w(px(0.))
                                            .truncate()
                                            .text_size(px(15.))
                                            .font_weight(FontWeight::SEMIBOLD),
                                    )
                                    .child(when(
                                        move || entry.get().pinned == Some(true),
                                        move || {
                                            crate::low_window_probe!(
                                                if entry.get_untracked().kind
                                                    == super::model::ConversationKind::Group
                                                {
                                                    "group-list-pin"
                                                } else {
                                                    "direct-list-pin"
                                                },
                                                view()
                                            )
                                            .w(px(13.))
                                            .h(px(13.))
                                            .flex_shrink_0()
                                            .child(glyph_tint(Icon::Pin, 13., "#a4a5a9"))
                                        },
                                    ))
                                    .child(when(move || !live(), || view().flex_1()))
                                    .child(when(
                                        move || !tiny(),
                                        move || {
                                            time()
                                                .style_when(live, |style| style.flex_shrink_0())
                                                .text_size(px(11.))
                                                .text_color(rgb(MUTED))
                                        },
                                    )),
                            )
                            .child(when(tiny, move || {
                                time()
                                    .min_w(px(0.))
                                    .truncate()
                                    .text_size(px(10.))
                                    .text_color(rgb(MUTED))
                            }))
                            .child(
                                view()
                                    .flex_row()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        text(move || {
                                            let row = entry.get();
                                            if row.draft.is_empty() {
                                                row.summary
                                            } else {
                                                format!(
                                                    "{} {}",
                                                    crate::lang::copy("[草稿]", "[Draft]"),
                                                    row.draft
                                                )
                                            }
                                        })
                                        .flex_1()
                                        .min_w(px(0.))
                                        .truncate()
                                        .text_size(px(13.))
                                        .line_height(px(19.))
                                        .text_color(rgb(MUTED)),
                                    )
                                    .child(when(
                                        move || entry.get().muted == Some(true),
                                        || glyph_tint(Icon::Mute, 14., "#888c95"),
                                    ))
                                    .child(when(
                                        move || {
                                            data.get().scope.provenance == Provenance::Live
                                                && entry.get().muted == Some(true)
                                                && entry.get().unread.is_some_and(|n| n > 0)
                                        },
                                        move || {
                                            text(move || {
                                                format!(
                                                    "{}{}",
                                                    entry.get().unread.unwrap_or_default(),
                                                    crate::lang::copy("未读", " unread")
                                                )
                                            })
                                            .text_size(px(11.))
                                            .text_color(rgb(MUTED))
                                        },
                                    ))
                                    .child(when(
                                        move || {
                                            entry.get().muted != Some(true)
                                                && entry.get().unread.is_some_and(|n| n > 0)
                                        },
                                        move || {
                                            view().translate_y(px(4.)).child(badge(move || {
                                                entry.get().unread.unwrap_or_default().to_string()
                                            }))
                                        },
                                    )),
                            ),
                    )
            },
        )))
}
