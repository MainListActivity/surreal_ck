use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, Provenance, Tool},
    parts::*,
};

pub fn composer(ui: &Presentation, conversation: String) -> impl IntoElement {
    let data = ui.data;
    let hooks = ui.input_menu_hooks.clone();
    let toolbar_hooks = hooks.clone();
    let pointer_hooks = hooks.clone();
    let change = ui.intent_dispatch();
    let submit = ui.intent_dispatch();
    let key_submit = ui.intent_dispatch();
    let mention_ui = ui.clone();
    let emoji_ui = ui.clone();
    let picture_ui = ui.clone();
    let attachment_ui = ui.clone();
    let ask = ui.intent_dispatch();
    let full_tools = move || data.get().selected().is_none_or(|item| !item.text_only);
    let menu_tools =
        move || full_tools() || data.get().selected().is_some_and(|item| item.can_compose);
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
    let root = crate::low_window_probe!("composer", view())
        .flex_shrink_0()
        .min_w(px(0.))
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
        ])
        .child(
            view()
                .flex_row()
                .h(move || {
                    let state = data.get();
                    let h = if state.scope.provenance == Provenance::Live {
                        (window().height.0 - keyboard_height().0).max(132.)
                    } else {
                        content_height(data)
                    };
                    px(if state.expanded_composer {
                        (h * 0.35).max(46.)
                    } else {
                        (h * 0.065).clamp(46., 78.)
                    })
                })
                .child(
                    crate::low_window_probe!("composer-input", input())
                        .disabled(move || {
                            !data
                                .get()
                                .selected()
                                .is_some_and(|thread| thread.draft_writable)
                        })
                        .multiline(true)
                        .submit_behavior(SubmitBehavior::Submit)
                        .placeholder(crate::lang::known_label("输入消息，Shift + Enter 换行"))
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
                        .min_w(px(0.))
                        .pl(px(3.))
                        .text_size(px(15.)),
                )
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
                .style_when(
                    move || {
                        data.get().scope.provenance == Provenance::Live
                            && landscape_desktop()
                            && narrow()
                    },
                    |style| style.flex_wrap(),
                )
                .items_center()
                .gap(move || px(if compact(data) { 0. } else { 6. }))
                .ml(px(-5.))
                .child(when(menu_tools, move || {
                    tool_button(
                        "表情",
                        Icon::Smile,
                        &emoji_ui,
                        Intent::OpenTool(Tool::Emoji),
                    )
                    .into_element()
                }))
                .child(when(full_tools, move || {
                    tool_button(
                        "提及成员",
                        Icon::Mention,
                        &mention_ui,
                        Intent::OpenTool(Tool::Mention),
                    )
                    .into_element()
                }))
                .child(when(full_tools, move || {
                    tool_button(
                        "发送图片",
                        Icon::Picture,
                        &picture_ui,
                        Intent::OpenTool(Tool::Picture),
                    )
                    .into_element()
                }))
                .child(when(full_tools, move || {
                    tool_button(
                        "添加附件",
                        Icon::Attach,
                        &attachment_ui,
                        Intent::OpenTool(Tool::Attach),
                    )
                    .into_element()
                }))
                .child(when(
                    move || !narrow() && full_tools(),
                    || view().mx(px(6.)).w(px(1.)).h(px(19.)).bg(rgb(0xe4e5e9)),
                ))
                .child(when(full_tools, move || {
                    let ask = ask.clone();
                    crate::low_window_probe!("问问吉吉", button())
                        .accessibility_label(crate::lang::known_a11y("问问吉吉"))
                        .on_press(move || ask(Intent::OpenTool(Tool::Ask)))
                        .flex_row()
                        .items_center()
                        .gap_1()
                        .rounded_full()
                        .pl(|| px(if narrow() { 4. } else { 8. }))
                        .pr(|| px(if narrow() { 4. } else { 11. }))
                        .py(|| px(if narrow() { 4. } else { 5. }))
                        .bg(rgb(0xfff8de))
                        .child(brand(21.))
                        .child(
                            text(crate::lang::known_label("问问吉吉"))
                                .text_size(|| px(if narrow() { 11. } else { 13. })),
                        )
                }))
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
                                .accessibility_label(move || {
                                    Some(SharedString::from(
                                        if data.get().scope.provenance == Provenance::Example {
                                            crate::lang::known("示例发送（不连接真实会话）")
                                        } else {
                                            crate::lang::known("发送消息")
                                        },
                                    ))
                                })
                                .on_press(move || {
                                    // The sender is within the overlay's toolbar
                                    // anchor. A mouse/tap closes an open menu,
                                    // without dispatching a send or losing draft.
                                    if let Some(hooks) = pointer_hooks.as_ref()
                                        && hooks.menu.get_untracked().is_some()
                                    {
                                        (hooks.close)();
                                        return;
                                    }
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
                                .child(text(crate::lang::known_label("发送")).text_size(px(14.))),
                        )
                        .child(view().w(px(1.)).h(px(15.)).bg(rgba(0x20212735).to_hsla()))
                        .child(
                            crate::low_window_probe!("发送方式", button())
                                .accessibility_label(crate::lang::known_a11y("发送方式"))
                                .disabled(move || !menu_tools())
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
            if let Some(hooks) = toolbar_hooks {
                toolbar.element_ref(&hooks.toolbar)
            } else {
                toolbar
            }
        });
    if let Some(hooks) = hooks {
        let active = hooks.menu;
        root.style_when(
            move || active.get().is_some(),
            |style| style.border_color(rgb(0xeaca52)),
        )
        .child(super::input_menus::screen(hooks))
    } else {
        root
    }
}
