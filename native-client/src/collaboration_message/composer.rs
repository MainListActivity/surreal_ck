use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Provenance, Tool},
    parts::*,
};

pub fn composer(ui: &Presentation, conversation: String) -> impl IntoElement {
    let data = ui.data;
    let hooks = ui.composer_hooks.clone();
    let mode_enabled = hooks.is_some();
    let menu_active = hooks.as_ref().map(|h| h.menu_active.clone());
    let editor_focused = signal(false);
    let composing = signal(false);
    let shortcut = ui.intent_dispatch();
    let shortcut_gate = conversation.clone();
    let shortcut_target = conversation.clone();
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
    let root = view()
        .mx(gutter)
        .mb(move || {
            px(if narrow() {
                14.
            } else if compact(data) {
                16.
            } else {
                24.
            })
        })
        .px(|| px(if narrow() { 12. } else { 16. }))
        .pt(move || px(if compact(data) { 12. } else { 17. }))
        .pb(move || px(if compact(data) { 12. } else { 13. }))
        .gap(px(0.))
        .rounded(px(18.))
        .border_1()
        .border_color(rgb(0xdedfe4))
        .bg(rgb(0xffffff))
        .shadow([
            BoxShadow {
                offset_x: px(0.),
                offset_y: px(3.),
                blur: px(15.),
                spread: px(0.),
                color: rgba(0x20243e09).into(),
                inset: false,
            },
            BoxShadow {
                offset_x: px(0.),
                offset_y: px(1.),
                blur: px(3.),
                spread: px(0.),
                color: rgba(0x20243e05).into(),
                inset: false,
            },
        ]);
    let root = if mode_enabled {
        root.focus_within(|s| s.border_color(rgb(0xeaca52)))
            .style_when(
                move || menu_active.as_ref().is_some_and(|active| active()),
                |s| s.border_color(rgb(0xeaca52)),
            )
    } else {
        root
    };
    root.child(
        view()
            .flex_row()
            .h(move || {
                let state = data.get();
                px(if state.expanded_composer {
                    (content_height(data) * 0.35).max(62.)
                } else {
                    (content_height(data) * 0.065).clamp(46., 78.)
                })
            })
            .child({
                let editor = input()
                    .multiline(true)
                    .submit_behavior(move || {
                        if mode_enabled && data.get().send_on_enter != Some(true) {
                            SubmitBehavior::Newline
                        } else {
                            SubmitBehavior::Submit
                        }
                    })
                    .on_focus(move || editor_focused.set(true))
                    .on_blur(move || {
                        editor_focused.set(false);
                        composing.set(false);
                    })
                    .on_composition_change(move |value: &Composition| {
                        composing.set(value.composing)
                    })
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
                        if (!mode_enabled
                            || (data.get_untracked().send_on_enter == Some(true)
                                && !composing.get_untracked()))
                            && eligible(&key_gate)
                        {
                            key_submit(Intent::SubmitDraft {
                                conversation: key_target.clone(),
                            });
                        }
                    })
                    .flex_1()
                    .pl(px(3.))
                    .text_size(px(15.));
                if let Some(hooks) = hooks.as_ref() {
                    editor.element_ref(&hooks.editor)
                } else {
                    editor
                }
            })
            .child(icon_button(
                "切换输入框大小",
                Icon::Expand,
                ui,
                Intent::ToggleComposer,
            )),
    )
    .child({
        let toolbar = view()
            .flex_row()
            .items_center()
            .gap(move || px(if compact(data) { 0. } else { 6. }))
            .ml(px(-5.))
            .child(tool_button(
                "表情",
                Icon::Smile,
                ui,
                Intent::OpenTool(Tool::Emoji),
            ))
            .child(tool_button(
                "提及成员",
                Icon::Mention,
                ui,
                Intent::OpenTool(Tool::Mention),
            ))
            .child(tool_button(
                "发送图片",
                Icon::Picture,
                ui,
                Intent::OpenTool(Tool::Picture),
            ))
            .child(tool_button(
                "添加附件",
                Icon::Attach,
                ui,
                Intent::OpenTool(Tool::Attach),
            ))
            .child(when(
                || !narrow(),
                || view().mx(px(6.)).w(px(1.)).h(px(19.)).bg(rgb(0xe4e5e9)),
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
                    .pl(|| px(if narrow() { 4. } else { 8. }))
                    .pr(|| px(if narrow() { 4. } else { 11. }))
                    .py(|| px(if narrow() { 4. } else { 5. }))
                    .bg(rgb(0xfff8de))
                    .child(brand(21.))
                    .child(text("问问吉吉").text_size(|| px(if narrow() { 11. } else { 13. }))),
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
                            .accessibility_label(
                                if data.get_untracked().scope.provenance == Provenance::Example {
                                    "示例发送（不连接真实会话）"
                                } else {
                                    "发送"
                                },
                            )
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
                            .justify_center()
                            .gap_1()
                            .w(|| px(if narrow() { 43. } else { 78. }))
                            .h(px(37.))
                            .child(when(|| !narrow(), || glyph(Icon::Send, 16.)))
                            .child(text("发送").text_size(px(14.))),
                    )
                    .child(view().w(px(1.)).h(px(15.)).bg(rgba(0x20212735).to_hsla()))
                    .child(
                        button()
                            .accessibility_label("发送方式")
                            .on_press({
                                let dispatch = ui.intent_dispatch();
                                move || dispatch(Intent::OpenTool(Tool::SendMode))
                            })
                            .w(px(34.))
                            .h(px(37.))
                            .items_center()
                            .justify_center()
                            .child(glyph(Icon::Down, 15.)),
                    ),
            );
        if let Some(hooks) = hooks.as_ref() {
            toolbar.element_ref(&hooks.toolbar)
        } else {
            toolbar
        }
    })
    .child(when(
        move || {
            mode_enabled
                && editor_focused.get()
                && !composing.get()
                && data.get().send_on_enter.is_some()
                && data
                    .get()
                    .selected()
                    .is_some_and(|thread| thread.id == shortcut_gate && thread.can_compose)
        },
        move || {
            let send = shortcut.clone();
            let target = shortcut_target.clone();
            // Register only for the focused composer lifetime, never for
            // a search field or an input method still composing text.
            on_key_with(
                "mod+enter",
                KeyOptions {
                    when: nsh_core::keymap::When::Always,
                    repeat: false,
                },
                move |_| {
                    let snapshot = data.get_untracked();
                    if editor_focused.get_untracked()
                        && !composing.get_untracked()
                        && snapshot.send_on_enter.is_some()
                        && snapshot.selected().is_some_and(|thread| {
                            thread.id == target
                                && thread.can_compose
                                && !thread.draft.trim().is_empty()
                        })
                    {
                        send(Intent::SubmitDraft {
                            conversation: target.clone(),
                        });
                    }
                },
            );
            view().absolute().w(px(0.)).h(px(0.))
        },
    ))
}
