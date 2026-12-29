use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Tool},
    parts::*,
};

pub fn header(ui: &Presentation) -> impl IntoElement {
    let data = ui.data;
    let members_ui = ui.clone();
    let open = ui.intent_dispatch();
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .px(gutter)
        .h(|| {
            px(if narrow() {
                62.
            } else if compact() {
                65.
            } else {
                78.
            })
        })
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
                .flex_row()
                .items_center()
                .gap_2()
                .child(
                    text(move || {
                        data.get()
                            .selected()
                            .map(|item| item.title.clone())
                            .unwrap_or_else(|| "消息".into())
                    })
                    .text_size(|| px(if narrow() { 17. } else { 19. }))
                    .font_weight(FontWeight::SEMIBOLD),
                )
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
        .child(view().flex_1())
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
                        move |person, _| {
                            avatar(
                                move || {
                                    let item = person.get();
                                    (item.name, item.picture)
                                },
                                resolve,
                                32.,
                            )
                        },
                    ))
                    .child(
                        view()
                            .w(px(32.))
                            .h(px(32.))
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
                            ),
                    )
            },
        ))
        .child(icon_button(
            "查找聊天记录",
            Icon::Search,
            ui,
            Intent::OpenTool(Tool::SearchHistory),
        ))
        .child(view().style_when(narrow, |s| s.hidden()).child(icon_button(
            "发起语音通话",
            Icon::Phone,
            ui,
            Intent::OpenTool(Tool::Phone),
        )))
        .child(icon_button(
            "发起视频会议",
            Icon::Video,
            ui,
            Intent::OpenTool(Tool::Video),
        ))
        .child(icon_button(
            "会话详情",
            Icon::More,
            ui,
            Intent::OpenTool(Tool::Details),
        ))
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
                .gap_2()
                .mx(gutter)
                .mt(px(11.))
                .px_3()
                .py_2()
                .rounded(px(10.))
                .bg(rgb(0xfff9e7))
                .child(glyph(Icon::Notice, 17.))
                .child(text("群公告").text_size(px(13.)).text_color(rgb(0x73520a)))
                .child(
                    text(move || {
                        let full = data
                            .get()
                            .selected()
                            .and_then(|item| item.announcement.clone())
                            .unwrap_or_default();
                        let max = if narrow() { 15 } else { 80 };
                        let mut short: String = full.chars().take(max).collect();
                        if full.chars().count() > max {
                            short.push('…');
                        }
                        short
                    })
                    .flex_1()
                    .text_size(px(13.))
                    .text_color(rgb(0x665327)),
                )
                .child(glyph(Icon::Chevron, 14.))
        },
    )
}
