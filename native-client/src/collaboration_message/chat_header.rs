use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Tool},
    parts::*,
};

pub fn header(ui: &Presentation) -> impl IntoElement {
    let data = ui.data;
    let tiny = ui.clone();
    let ordinary = ui.clone();
    when(
        move || data.get().scope.provenance == super::model::Provenance::Live && tiny_desktop(),
        move || tiny_header(&tiny).into_element(),
    )
    .otherwise(move || ordinary_header(&ordinary).into_element())
}

// At the platform's extremely small desktop minimum, each actual title and
// action owns a non-shrinking vertical slot inside the existing thread scroll.
// Avoid combining competing row/column flex refinements on the title button.
fn tiny_action_row(_label: &'static str, control: impl IntoElement) -> impl IntoElement {
    crate::low_window_probe!(_label, view())
        .h(px(34.))
        .min_h(px(34.))
        .flex_shrink_0()
        .items_start()
        .child(control)
}

fn tiny_header(ui: &Presentation) -> impl IntoElement {
    let data = ui.data;
    let full_tools = move || data.get().selected().is_none_or(|item| !item.text_only);
    let open = ui.intent_dispatch();
    let history_ui = ui.clone();
    let video_ui = ui.clone();
    let header_height = move || px(if full_tools() { 186. } else { 115. });
    crate::low_window_probe!("chat-header", view())
        .flex_col()
        .items_stretch()
        .gap(px(2.))
        .px(px(6.))
        .min_w(px(0.))
        .h(header_height)
        .min_h(header_height)
        .flex_shrink_0()
        .border_b_1()
        .border_color(rgb(LINE))
        .child(tiny_action_row(
            "header-back-slot",
            icon_button("返回", Icon::Back, ui, Intent::BackToList),
        ))
        .child(
            crate::low_window_probe!("header-title-slot", view())
                .h(px(40.))
                .min_h(px(40.))
                .flex_shrink_0()
                .items_stretch()
                .child(
                    button()
                        .on_press(move || open(Intent::OpenTool(Tool::Details)))
                        .h(px(40.))
                        .min_h(px(40.))
                        .min_w(px(0.))
                        .flex_shrink_0()
                        .self_stretch()
                        .flex_row()
                        .items_center()
                        .gap_1()
                        .child(
                            crate::low_window_probe!(
                                "chat-title",
                                text(move || {
                                    data.get()
                                        .selected()
                                        .map(|item| item.title.clone())
                                        .unwrap_or_else(|| crate::lang::known("消息").into())
                                })
                            )
                            .flex_1()
                            .min_w(px(0.))
                            .truncate()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD),
                        )
                        .child(when(
                            move || {
                                data.get().selected().is_some_and(|item| {
                                    item.kind == super::model::ConversationKind::Group
                                })
                            },
                            || {
                                crate::low_window_probe!(
                                    "group-badge",
                                    text(crate::lang::known_label("实验功能"))
                                )
                                .text_size(px(12.))
                                .text_color(rgb(MUTED))
                                .flex_shrink_0()
                            },
                        )),
                ),
        )
        .child(when(full_tools, move || {
            tiny_action_row(
                "header-search-slot",
                icon_button(
                    "查找聊天记录",
                    Icon::Search,
                    &history_ui,
                    Intent::OpenTool(Tool::SearchHistory),
                ),
            )
            .into_element()
        }))
        .child(when(full_tools, move || {
            tiny_action_row(
                "header-video-slot",
                icon_button(
                    "发起视频会议",
                    Icon::Video,
                    &video_ui,
                    Intent::OpenTool(Tool::Video),
                ),
            )
            .into_element()
        }))
        .child(tiny_action_row(
            "header-details-slot",
            icon_button("会话详情", Icon::More, ui, Intent::OpenTool(Tool::Details)),
        ))
}

fn ordinary_header(ui: &Presentation) -> impl IntoElement {
    let data = ui.data;
    let mark_read = ui.intent_dispatch();
    let members_ui = ui.clone();
    let history_ui = ui.clone();
    let phone_ui = ui.clone();
    let video_ui = ui.clone();
    let full_tools = move || data.get().selected().is_none_or(|item| !item.text_only);
    let open = ui.intent_dispatch();
    let live = move || data.get().scope.provenance == super::model::Provenance::Live;
    crate::low_window_probe!("chat-header", view())
        .flex_row()
        .items_center()
        .gap(move || {
            px(if narrow() {
                0.
            } else if compact(data) {
                5.
            } else {
                12.
            })
        })
        .px(gutter)
        .h(move || {
            px(if narrow() {
                62.
            } else if compact(data) {
                65.
            } else {
                78.
            })
        })
        .flex_shrink_0()
        .min_w(px(0.))
        .border_b_1()
        .border_color(rgb(LINE))
        .child(
            view()
                .style_when(|| !narrow(), |s| s.hidden())
                .child(icon_button("返回", Icon::Back, ui, Intent::BackToList)),
        )
        .child(
            button()
                .on_press(move || open(Intent::OpenTool(Tool::Details)))
                .min_w(px(0.))
                .style_when(live, |s| s.flex_1())
                .flex_row()
                .items_center()
                .gap_2()
                .child(
                    crate::low_window_probe!(
                        "chat-title",
                        text(move || {
                            data.get()
                                .selected()
                                .map(|item| item.title.clone())
                                .unwrap_or_else(|| crate::lang::known("消息").into())
                        })
                    )
                    .min_w(px(0.))
                    .style_when(live, |s| s.flex_1())
                    .truncate()
                    .text_size(|| px(if narrow() { 16. } else { 19. }))
                    .font_weight(FontWeight::SEMIBOLD),
                )
                .child(when(
                    move || {
                        data.get().scope.provenance == super::model::Provenance::Live
                            && data.get().selected().is_some_and(|item| {
                                item.kind == super::model::ConversationKind::Group
                            })
                    },
                    || {
                        crate::low_window_probe!(
                            "group-badge",
                            text(crate::lang::known_label("实验功能"))
                        )
                        .text_size(px(12.))
                        .text_color(rgb(MUTED))
                        .flex_shrink_0()
                    },
                ))
                .child(when(
                    move || {
                        !narrow()
                            && data
                                .get()
                                .selected()
                                .is_some_and(|item| item.member_count.is_some_and(|n| n > 2))
                    },
                    move || {
                        view()
                            .flex_row()
                            .items_center()
                            .gap_1()
                            .child(glyph(Icon::Users, 16.))
                            .child(
                                text(move || {
                                    data.get()
                                        .selected()
                                        .and_then(|item| item.member_count)
                                        .map(|count| count.to_string())
                                        .unwrap_or_default()
                                })
                                .text_size(px(13.))
                                .text_color(rgb(MUTED)),
                            )
                    },
                )),
        )
        .child(when(move || !live(), || view().flex_1()))
        .child(when(
            move || {
                window().width.0 > 1140.
                    && data
                        .get()
                        .selected()
                        .is_some_and(|item| item.member_count.is_some_and(|n| n > 2))
            },
            move || {
                let resolve = members_ui.resolve_asset;
                view()
                    .flex_row()
                    .items_center()
                    .gap(px(2.))
                    .child(each(
                        move || {
                            data.get()
                                .selected()
                                .map(|item| {
                                    item.members.iter().take(3).cloned().collect::<Vec<_>>()
                                })
                                .unwrap_or_default()
                        },
                        |person: &super::model::Person| person.id.clone(),
                        move |person, index| {
                            view()
                                .style_when(move || index.get() > 0, |s| s.ml(px(-7.)))
                                .child(avatar_circle(
                                    move || {
                                        let item = person.get();
                                        (item.name, item.picture)
                                    },
                                    resolve,
                                    32.,
                                ))
                        },
                    ))
                    .child(when(
                        move || {
                            data.get()
                                .selected()
                                .is_some_and(|item| item.member_count.is_some_and(|n| n > 3))
                        },
                        move || {
                            view()
                                .w(px(32.))
                                .h(px(32.))
                                .ml(px(-7.))
                                .rounded_full()
                                .bg(rgb(SURFACE))
                                .items_center()
                                .justify_center()
                                .child(
                                    text(move || {
                                        data.get()
                                            .selected()
                                            .and_then(|item| item.member_count)
                                            .map(|n| format!("+{}", n.saturating_sub(3)))
                                            .unwrap_or_default()
                                    })
                                    .text_color(rgb(MUTED))
                                    .text_size(px(12.)),
                                )
                        },
                    ))
            },
        ))
        .child(when(
            move || {
                window().width.0 > 1140.
                    && data
                        .get()
                        .selected()
                        .is_some_and(|item| item.member_count.is_some_and(|n| n > 2))
            },
            || view().w(px(1.)).h(px(19.)).bg(rgb(LINE)),
        ))
        .child(when(
            move || {
                live()
                    && data.with(|snapshot| {
                        snapshot.selected().is_some_and(|item| {
                            item.activity_writable
                                && item.unread.is_some_and(|n| n > 0)
                                && item.latest_received.is_some()
                        })
                    })
            },
            move || {
                let send = mark_read.clone();
                button()
                    .accessibility_label(crate::lang::known_a11y("标为已读"))
                    .on_press(move || {
                        let snapshot = data.get_untracked();
                        if lifecycle().name() == "active"
                            && let Some(item) = snapshot.selected()
                            && let Some(id) = item.latest_received.clone()
                        {
                            send(Intent::ReadThrough {
                                conversation: item.id.clone(),
                                id,
                            });
                        }
                    })
                    .h(px(44.))
                    .flex_shrink_0()
                    .items_center()
                    .justify_center()
                    .child(
                        text(|| {
                            if narrow() {
                                crate::lang::known("已读")
                            } else {
                                crate::lang::known("标为已读")
                            }
                        })
                        .text_size(px(13.))
                        .text_color(rgb(MUTED)),
                    )
            },
        ))
        .child(when(full_tools, move || {
            icon_button(
                "查找聊天记录",
                Icon::Search,
                &history_ui,
                Intent::OpenTool(Tool::SearchHistory),
            )
            .into_element()
        }))
        .child(when(full_tools, move || {
            view().style_when(narrow, |s| s.hidden()).child(icon_button(
                "发起语音通话",
                Icon::Phone,
                &phone_ui,
                Intent::OpenTool(Tool::Phone),
            ))
        }))
        .child(when(full_tools, move || {
            icon_button(
                "发起视频会议",
                Icon::Video,
                &video_ui,
                Intent::OpenTool(Tool::Video),
            )
            .into_element()
        }))
        .child(view().mr(px(-6.)).child(icon_button(
            "会话详情",
            Icon::More,
            ui,
            Intent::OpenTool(Tool::Details),
        )))
}

pub fn announcement(ui: &Presentation) -> impl IntoElement {
    let data = ui.data;
    let dispatch = ui.intent_dispatch();
    when(
        move || {
            data.get()
                .selected()
                .is_some_and(|item| item.announcement.is_some())
        },
        move || {
            let dispatch = dispatch.clone();
            button()
                .on_press(move || dispatch(Intent::OpenTool(Tool::Announcement)))
                .flex_row()
                .items_center()
                .gap(px(9.))
                .mx(gutter)
                .mt(move || px(if compact(data) { 10. } else { 16. }))
                .h(move || px(if compact(data) { 38. } else { 42. }))
                .px(px(15.))
                .rounded(px(10.))
                .bg(rgb(0xfff9e7))
                .child(glyph_tint(Icon::Notice, 17., "#ad7700"))
                .child(
                    text(crate::lang::known_label("群公告"))
                        .text_size(px(13.))
                        .text_color(rgb(0x73520a)),
                )
                .child(view().w(px(1.)).h(px(16.)).bg(rgb(0xecdca9)))
                .child(
                    text(move || {
                        data.get()
                            .selected()
                            .and_then(|item| item.announcement.clone())
                            .unwrap_or_default()
                    })
                    .flex_1()
                    .min_w(px(0.))
                    .truncate()
                    .text_size(px(13.))
                    .line_height(px(16.))
                    .text_color(rgb(0x665327)),
                )
                .child(glyph(Icon::Chevron, 14.))
        },
    )
}
