use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Provenance, Tool},
    parts::*,
};

pub fn composer(ui: &Presentation, conversation: String) -> impl IntoElement {
    let data = ui.data;
    let change = ui.intent_dispatch();
    let submit = ui.intent_dispatch();
    let key_submit = ui.intent_dispatch();
    let lens = conversation.clone();
    let change_target = conversation.clone();
    let key_target = conversation.clone();
    let submit_target = conversation.clone();
    let key_gate = conversation.clone();
    let submit_gate = conversation.clone();
    let disabled_gate = conversation;
    let eligible = move |target: &str| {
        data.get().selected().is_some_and(|thread| {
            thread.id == target && thread.can_compose && !thread.draft.trim().is_empty()
        })
    };
    view()
        .mx(gutter)
        .mb(|| px(if narrow() { 14. } else { 24. }))
        .p_3()
        .gap_2()
        .rounded(px(18.))
        .border_1()
        .border_color(rgb(0xdedfe4))
        .bg(rgb(0xffffff))
        .shadow_sm()
        .child(
            view()
                .flex_row()
                .h(move || {
                    let state = data.get();
                    px(if state.expanded_composer {
                        (window().height.0 * 0.25).max(62.)
                    } else if compact() {
                        48.
                    } else {
                        62.
                    })
                })
                .child(
                    input()
                        .multiline(true)
                        .submit_behavior(SubmitBehavior::Submit)
                        .placeholder("输入消息，Shift + Enter 换行")
                        .value(move || {
                            data.get()
                                .selected()
                                .filter(|thread| thread.id == lens)
                                .map(|thread| thread.draft.clone())
                                .unwrap_or_default()
                        })
                        .on_change(move |value: &str| {
                            if data.get_untracked().selected_id.as_ref() == Some(&change_target) {
                                change(Intent::ChangeDraft {
                                    conversation: change_target.clone(),
                                    text: value.to_owned(),
                                });
                            }
                        })
                        .on_submit(move |_: &str| {
                            if eligible(&key_gate) {
                                key_submit(Intent::SubmitDraft {
                                    conversation: key_target.clone(),
                                });
                            }
                        })
                        .flex_1()
                        .text_size(px(14.)),
                )
                .child(icon_button(
                    "切换输入框大小",
                    Icon::Expand,
                    ui,
                    Intent::ToggleComposer,
                )),
        )
        .child(
            view()
                .flex_row()
                .items_center()
                .gap(|| px(if narrow() { 0. } else { 6. }))
                .child(icon_button(
                    "表情",
                    Icon::Smile,
                    ui,
                    Intent::OpenTool(Tool::Emoji),
                ))
                .child(icon_button(
                    "提及成员",
                    Icon::Mention,
                    ui,
                    Intent::OpenTool(Tool::Mention),
                ))
                .child(icon_button(
                    "发送图片",
                    Icon::Picture,
                    ui,
                    Intent::OpenTool(Tool::Picture),
                ))
                .child(icon_button(
                    "添加附件",
                    Icon::Attach,
                    ui,
                    Intent::OpenTool(Tool::Attach),
                ))
                .child(
                    button()
                        .on_press({
                            let dispatch = ui.intent_dispatch();
                            move || dispatch(Intent::OpenTool(Tool::Ask))
                        })
                        .flex_row()
                        .items_center()
                        .gap_1()
                        .rounded_full()
                        .px_2()
                        .py_1()
                        .bg(rgb(0xfff8de))
                        .child(brand(20.))
                        .child(text("问问吉吉").text_size(px(12.))),
                )
                .child(view().flex_1())
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .h(px(37.))
                        .rounded(px(11.))
                        .bg(rgb(GOLD))
                        .child(
                            button()
                                .on_press(move || {
                                    if eligible(&submit_gate) {
                                        submit(Intent::SubmitDraft {
                                            conversation: submit_target.clone(),
                                        });
                                    }
                                })
                                .disabled(move || !eligible(&disabled_gate))
                                .flex_row()
                                .items_center()
                                .gap_1()
                                .px_2()
                                .child(when(|| !narrow(), || glyph(Icon::Send, 16.)))
                                .child(
                                    text(move || {
                                        if data.get().scope.provenance == Provenance::Example {
                                            "示例发送"
                                        } else {
                                            "发送"
                                        }
                                    })
                                    .text_size(px(13.)),
                                ),
                        )
                        .child(icon_button(
                            "发送方式",
                            Icon::Down,
                            ui,
                            Intent::OpenTool(Tool::SendMode),
                        )),
                ),
        )
}
