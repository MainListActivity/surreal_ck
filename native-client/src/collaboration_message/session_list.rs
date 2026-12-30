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
    button()
        .on_press(move || dispatch(Intent::SelectFilter(value)))
        .disabled(move || data.get().scope.provenance == Provenance::Live && value != Filter::All)
        .disabled_style(|s| s.opacity(0.55))
        .rounded(px(9.))
        .min_w(px(53.))
        .px_3()
        .h(px(30.))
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
            text(title)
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
    let retry_dispatch = ui.intent_dispatch();
    view()
        .flex_1()
        .bg(rgb(0xffffff))
        .child(
            view()
                .flex_row()
                .items_center()
                .justify_between()
                .h(move || px(if compact(data) { 65. } else { 78. }))
                .px(px(22.))
                .child(
                    text("消息")
                        .text_size(px(24.))
                        .font_weight(FontWeight::BOLD),
                )
                .child(
                    button()
                        .on_press(move || new_dispatch(Intent::OpenTool(Tool::NewConversation)))
                        .accessibility_label("新建会话")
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
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .mx(px(19.))
                .px_3()
                .h(px(39.))
                .rounded(px(11.))
                .bg(rgb(SURFACE))
                .child(glyph_tint(Icon::Search, 17., "#838891"))
                .child(
                    when(
                        move || data.get().scope.provenance == Provenance::Live,
                        || {
                            text("历史搜索暂未开通")
                                .flex_1()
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
                            .placeholder("搜索")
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
                .child(filter_button(&ui, Filter::All, "全部"))
                .child(filter_button(&ui, Filter::Unread, "未读"))
                .child(filter_button(&ui, Filter::Group, "群聊")),
        )
        .child(when(
            move || data.get().scope.provenance == Provenance::Live,
            || {
                text("仅当前连接会话 · 多会话、群聊、未读暂未开通")
                    .mx(px(19.))
                    .mb(px(8.))
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
            },
        ))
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
                        text("显示上次读取的会话 · 可能不是最新")
                            .flex_1()
                            .text_size(px(12.))
                            .text_color(rgb(MUTED)),
                    )
                    .child(when(
                        move || data.get().list_phase == ReadPhase::Failed,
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
                                .child(text("重试").text_size(px(12.)))
                        },
                    ))
            },
        ))
        .child(when(
            move || data.get().visible().is_empty(),
            move || {
                empty_state::message(
                    move || data.get().list_empty_label().to_owned(),
                    move || data.get().list_phase == ReadPhase::Failed,
                    ReadTarget::Conversations,
                    ui.clone(),
                )
            },
        ))
        .child(scroll().flex_1().px(px(11.)).child(each(
            move || data.get().visible(),
            |entry| entry.id.clone(),
            move |entry, _| {
                let send = row_dispatch.clone();
                button()
                    .on_press(move || send(Intent::OpenConversation(entry.get_untracked().id)))
                    .flex_row()
                    .items_center()
                    .gap_3()
                    .px_3()
                    .py(move || px(if compact(data) { 11. } else { 14. }))
                    .h(move || px(if compact(data) { 69. } else { 75. }))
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
                    .child(avatar(
                        move || {
                            let item = entry.get();
                            (item.title, item.picture)
                        },
                        resolver,
                        46.,
                    ))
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
                                        text(move || entry.get().title)
                                            .text_size(px(15.))
                                            .font_weight(FontWeight::SEMIBOLD),
                                    )
                                    .child(when(
                                        move || entry.get().pinned == Some(true),
                                        || glyph_tint(Icon::Pin, 13., "#a4a5a9"),
                                    ))
                                    .child(view().flex_1())
                                    .child(
                                        text(move || entry.get().time_label)
                                            .text_size(px(11.))
                                            .text_color(rgb(MUTED)),
                                    ),
                            )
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
                                                format!("[草稿] {}", row.draft)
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
