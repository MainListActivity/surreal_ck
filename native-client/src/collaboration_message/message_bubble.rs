use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation, empty_state,
    model::{AttachmentKind, Delivery, Intent, Provenance, ReadPhase, ReadTarget, ScreenData},
    parts::*,
};

fn art_width(data: Signal<ScreenData>) -> Points {
    let size = window();
    px(if size.width.0 <= 820. {
        (size.width.0 - 80.).max(100.)
    } else {
        (content_height(data) * 0.60 - 205.).clamp(260., 425.)
    })
}

pub fn history(ui: Presentation, conversation: String) -> impl IntoElement {
    let data = ui.data;
    let resolve = ui.resolve_asset;
    let asset_dispatch = ui.intent_dispatch();
    let retry_dispatch = ui.intent_dispatch();
    let empty_ui = ui.clone();
    let resend_dispatch = ui.intent_dispatch();
    let empty_target = conversation.clone();
    let retry_target = conversation;
    view()
        .flex_1()
        .child(when(
            move || {
                data.get()
                    .selected()
                    .is_none_or(|item| item.messages.is_empty())
            },
            move || {
                empty_state::message(
                    move || {
                        data.get().selected().map_or_else(
                            || "选择一段会话".to_owned(),
                            |item| match item.thread_phase {
                                ReadPhase::Ready => format!("和{}打个招呼吧", item.title),
                                ReadPhase::Loading => "正在读取消息…".to_owned(),
                                ReadPhase::Failed => "读取消息失败，请重试。".to_owned(),
                                ReadPhase::Offline => "连接已断开，等待恢复。".to_owned(),
                                ReadPhase::Unavailable => "消息暂不可用。".to_owned(),
                            },
                        )
                    },
                    move || {
                        data.get()
                            .selected()
                            .is_some_and(|item| item.thread_phase == ReadPhase::Failed)
                    },
                    ReadTarget::Thread(empty_target.clone()),
                    empty_ui.clone(),
                )
            },
        ))
        .child(when(
            move || {
                data.get()
                    .selected()
                    .is_some_and(|item| !item.messages.is_empty())
            },
            move || {
                let asset_dispatch = asset_dispatch.clone();
                let retry_dispatch = retry_dispatch.clone();
                let retry_target = retry_target.clone();
                let resend_dispatch = resend_dispatch.clone();
                let live = data.get_untracked().scope.provenance == Provenance::Live;
                let scroll_ref = element_ref();
                // Restore initial position and follow new content only when already at
                // the end. Do not jump away from an older message the user is reading.
                let geometry = signal(None::<(f32, f32, f32)>);
                let follow_ref = scroll_ref;
                if live {
                    watch_scroll(move || scroll_ref.node(), move |event| {
                        let next = (event.offset.y.0, event.content_size.height.0, event.size.height.0);
                        let previous = geometry.get_untracked();
                        if previous.is_none_or(|(offset, total, viewport)| {
                            (total != next.1 || viewport != next.2) && total - (offset + viewport) <= 80.
                        }) && next.1 - (next.0 + next.2) > 1. {
                            follow_ref.scroll_to_end(false);
                        }
                        if previous != Some(next) { geometry.set(Some(next)); }
                    });
                }
                scroll()
                    .element_ref(&scroll_ref)
                    .keyboard_taps(KeyboardTaps::Handled)
                    .flex_1()
                    .px(gutter)
                    .child(
                        view()
                            .gap(move || px(if compact(data) { 15. } else { 22. }))
                            .pt(move || px(if narrow() { 8. } else if compact(data) { 11. } else { 15. }))
                            .pb(px(14.))
                            .child(when(
                                move || {
                                    data.get()
                                        .selected()
                                        .is_some_and(|item| item.thread_phase != ReadPhase::Ready)
                                },
                                move || {
                                    let send = retry_dispatch.clone();
                                    let thread_id = retry_target.clone();
                                    view().flex_row().items_center().gap_2()
                                        .child(text("显示上次读取的消息 · 可能不是最新")
                                            .flex_1().text_size(px(12.)).text_color(rgb(MUTED)))
                                        .child(when(
                                            move || data.get().selected().is_some_and(|item| item.thread_phase == ReadPhase::Failed),
                                            move || {
                                                let send = send.clone();
                                                let target = thread_id.clone();
                                                button().on_press(move || {
                                                    send(Intent::RetryRead(ReadTarget::Thread(target.clone())));
                                                }).px_2().py_1().rounded(px(8.)).bg(rgb(TINT))
                                                    .child(text("重试").text_size(px(12.)))
                                            },
                                        ))
                                },
                            ))
                            .child(each(
                                move || {
                                    data.get()
                                        .selected()
                                        .map(|item| {
                                            item.messages
                                                .iter()
                                                .enumerate()
                                                .map(|(index, message)| {
                                                    let starts_day = index == 0
                                                        || item.messages[index - 1].day_label
                                                            != message.day_label;
                                                    (item.id.clone(), message.clone(), starts_day)
                                                })
                                                .collect::<Vec<_>>()
                                        })
                                        .unwrap_or_default()
                                },
                                |entry| (entry.0.clone(), entry.1.id.clone()),
                                move |entry, _| {
                                    let dispatch = asset_dispatch.clone();
                                    let resend_dispatch = resend_dispatch.clone();
                                    let mine = move || data.get().own_message(&entry.get().1);
                                    let clip = move || entry.get().1.attachment;
                                    let open_file = button()
                                        .accessibility_label("打开附件")
                                        .on_press(move || {
                                            let (conversation, message, _) = entry.get_untracked();
                                            if let Some(attachment) = message.attachment
                                                && attachment.can_open
                                            {
                                                dispatch(Intent::OpenAttachment {
                                                    conversation,
                                                    id: attachment.id,
                                                });
                                            }
                                        })
                                        .disabled(move || {
                                            !clip().is_some_and(|file| file.can_open)
                                        })
                                        .w(px(32.))
                                        .h(px(32.))
                                        .items_center()
                                        .justify_center()
                                        .rounded_full()
                                        .bg(rgb(SURFACE))
                                        .child(glyph(Icon::Download, 17.));
                                    view()
                                        .gap(move || px(if compact(data) { 11. } else { 17. }))
                                        .child(when(
                                            move || entry.get().2 && !entry.get().1.day_label.is_empty(),
                                            move || {
                                                view()
                                                    .items_center()
                                                    .child(
                                                        text(move || entry.get().1.day_label)
                                                            .line_height(px(18.))
                                                            .text_size(px(12.))
                                                            .text_color(rgb(MUTED)),
                                                    )
                                            },
                                        ))
                                        .child(
                                            view()
                                                .flex_row()
                                                .items_start()
                                                .gap(px(12.))
                                                .style_when(mine, |s| s.justify_end())
                                                .child(when(
                                                    move || !mine(),
                                                    move || {
                                                        avatar(
                                                            move || {
                                                                let sender = entry.get().1.sender;
                                                                (sender.name, sender.picture)
                                                            },
                                                            resolve,
                                                            40.,
                                                        )
                                                    },
                                                ))
                                                .child(
                                                    view()
                                                        .gap(move || px(if compact(data) { 6. } else { 8. }))
                                                        .items_start()
                                                        .max_w(|| {
                                                            px(if narrow() {
                                                                (window().width.0 - 80.).max(100.)
                                                            } else {
                                                                ((window().width.0 - 400.) * 0.80)
                                                                    .clamp(280., 650.)
                                                            })
                                                        })
                                                        .style_when(mine, |s| s.items_end())
                                                        .child(when(
                                                            move || !mine(),
                                                            move || {
                                                                view()
                                                                    .flex_row()
                                                                    .items_center()
                                                                    .h(px(18.))
                                                                    .gap_2()
                                                                    .child(
                                                                        text(move || {
                                                                            entry.get().1.sender.name
                                                                        })
                                                                        .text_size(px(13.))
                                                                        .line_height(px(18.))
                                                                        .text_color(rgb(0x656975)),
                                                                    )
                                                                    .child(
                                                                        text(move || {
                                                                            entry.get().1.time_label
                                                                        })
                                                                        .text_size(px(12.))
                                                                        .line_height(px(18.))
                                                                        .text_color(rgb(MUTED)),
                                                                    )
                                                            },
                                                        ))
                                                        .child(when(
                                                            move || !entry.get().1.body.is_empty(),
                                                            move || {
                                                                view()
                                                                    .px_4()
                                                                    .py(move || px(if compact(data) { 8. } else { 11. }))
                                                                    .rounded(px(14.))
                                                                    .style_when(
                                                                        move || narrow() && !mine() && entry.get().1.body.chars().count() > 18,
                                                                        |s| s.w(|| px((window().width.0 - 80.).max(100.))),
                                                                    )
                                                                    .style_when(mine, |s| {
                                                                        s.rounded_tr(px(4.))
                                                                    })
                                                                    .style_when(move || !mine(), |s| {
                                                                        s.rounded_tl(px(4.))
                                                                    })
                                                                    .bg(move || {
                                                                        if mine() {
                                                                            rgb(0xffee9c)
                                                                        } else {
                                                                            rgb(0xf4f5f7)
                                                                        }
                                                                    })
                                                                    .child(
                                                                        text(move || {
                                                                            entry.get().1.body
                                                                        })
                                                                        .text_size(|| {
                                                                            px(if narrow() {
                                                                                14.
                                                                            } else {
                                                                                15.
                                                                            })
                                                                        })
                                                                        .line_height(|| px(if narrow() { 22.4 } else { 24. }))
                                                                        .text_color(rgb(INK)),
                                                                    )
                                                            },
                                                        ))
                                                        .child(when(
                                                            move || {
                                                                clip().is_some_and(|file| {
                                                                    file.kind == AttachmentKind::Image
                                                                        && file.picture.as_ref()
                                                                            .and_then(|key| resolve(key))
                                                                            .is_some()
                                                                })
                                                            },
                                                            move || {
                                                                image(move || {
                                                                    clip().and_then(|file| file.picture)
                                                                        .and_then(|key| resolve(&key))
                                                                        .unwrap_or_default()
                                                                })
                                                                    .w(move || art_width(data))
                                                                    .h(move || px(art_width(data).0 * 529. / 940.))
                                                                    .rounded(px(13.))
                                                            },
                                                        ))
                                                        .child(
                                                            view()
                                                                .style_when(
                                                                    move || {
                                                                        clip().is_none_or(|file| {
                                                                            file.kind
                                                                                == AttachmentKind::Image
                                                                                && file.picture.as_ref()
                                                                                    .and_then(|key| resolve(key))
                                                                                    .is_some()
                                                                        })
                                                                    },
                                                                    |s| s.hidden(),
                                                                )
                                                                .flex_row()
                                                                .items_center()
                                                                .gap(|| px(if narrow() { 5. } else { 14. }))
                                                                .pl(|| px(if narrow() { 9. } else { 15. }))
                                                                .pr(|| px(if narrow() { 9. } else { 12. }))
                                                                .py(move || px(if compact(data) { 9. } else { 13. }))
                                                                .w(|| px(if narrow() {
                                                                    (window().width.0 - 80.).max(100.)
                                                                } else {
                                                                    345.
                                                                }))
                                                                .rounded(px(13.))
                                                                .border_1()
                                                                .border_color(rgb(0xe5e6ea))
                                                                .child(
                                                                    view()
                                                                        .w(px(37.))
                                                                        .h(px(43.))
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .rounded(px(8.))
                                                                        .bg(rgb(0xff6260))
                                                                        .child(glyph_tint(Icon::Paper, 24., "#ffffff"))
                                                                        .child(
                                                                            view().absolute().bottom(px(6.)).left(px(0.)).right(px(0.))
                                                                                .items_center().child(view().bg(rgb(0xff6260)).child(
                                                                                    text(move || match clip().map(|file| file.kind) {
                                                                                        Some(AttachmentKind::Pdf) => "PDF",
                                                                                        Some(AttachmentKind::Image) => "图片",
                                                                                        _ => "文件",
                                                                                    }).text_size(px(10.)).line_height(px(11.))
                                                                                        .font_weight(FontWeight::BOLD).text_color(rgb(0xffffff)),
                                                                                )),
                                                                        )
                                                                )
                                                                .child(
                                                                    view()
                                                                        .flex_1()
                                                                        .min_w(px(0.))
                                                                        .gap_1()
                                                                        .child(
                                                                            text(move || {
                                                                                clip().map(|file| file.name).unwrap_or_default()
                                                                            })
                                                                            .truncate()
                                                                            .text_size(px(14.))
                                                                            .line_height(px(21.)),
                                                                        )
                                                                        .child(
                                                                            text(move || {
                                                                                clip().map(|file| file.size_label).unwrap_or_default()
                                                                            })
                                                                            .text_size(px(12.))
                                                                            .text_color(rgb(MUTED)),
                                                                        ),
                                                                )
                                                                .child(open_file),
                                                        )
                                                        .child(when(
                                                            move || {
                                                                entry.get().1.reactions
                                                                    .is_some_and(|value| value > 0)
                                                            },
                                                            move || {
                                                                view()
                                                                    .px(px(10.))
                                                                    .py(px(3.))
                                                                    .rounded_full()
                                                                    .border_1()
                                                                    .border_color(rgb(0xe6e7eb))
                                                                    .child(
                                                                        text(move || {
                                                                            format!("👍 {}", entry.get().1.reactions.unwrap_or_default())
                                                                        })
                                                                        .text_size(px(12.))
                                                                        .line_height(px(17.)),
                                                                    )
                                                            },
                                                        ))
                                                        .child(when(
                                                            move || live && mine() && entry.get().1.delivery == Delivery::Unknown,
                                                            move || {
                                                                let send = resend_dispatch.clone();
                                                                button().on_press(move || {
                                                                    let (conversation, row, _) = entry.get_untracked();
                                                                    send(Intent::RetryMessage { conversation, id: row.id });
                                                                }).disabled(move || !data.get().selected().is_some_and(|item| item.can_compose))
                                                                    .px_2().py_1().rounded(px(8.)).bg(rgb(SURFACE))
                                                                    .child(text("核对后重发").text_size(px(12.)))
                                                            },
                                                        ))
                                                        .child(when(
                                                            move || {
                                                                entry.get().1.delivery.label().is_some()
                                                            },
                                                            move || {
                                                                text(move || {
                                                                    entry.get().1.delivery.label()
                                                                        .unwrap_or_default()
                                                                })
                                                                .text_size(px(11.))
                                                                .text_color(rgb(MUTED))
                                                            },
                                                        )),
                                                )
                                                .child(when(
                                                    mine,
                                                    move || {
                                                        avatar(
                                                            move || {
                                                                let sender = entry.get().1.sender;
                                                                (sender.name, sender.picture)
                                                            },
                                                            resolve,
                                                            40.,
                                                        )
                                                    },
                                                )),
                                        )
                                },
                            )),
                    )
            },
        ))
}
