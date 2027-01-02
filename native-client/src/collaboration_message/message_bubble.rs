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
    let empty_ui = ui.clone();
    let empty_target = conversation.clone();
    let retry_target = conversation;
    view()
        .flex_1()
        .min_h(px(0.))
        .min_w(px(0.))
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
                            || crate::lang::known("选择一段会话").to_owned(),
                            |item| match item.thread_phase {
                                ReadPhase::Ready => {
                                    if crate::lang::english() {
                                        format!("Say hello to {}", item.title)
                                    } else {
                                        format!("和{}打个招呼吧", item.title)
                                    }
                                }
                                ReadPhase::Loading => {
                                    crate::lang::known("正在读取消息…").to_owned()
                                }
                                ReadPhase::Failed => {
                                    crate::lang::known("读取消息失败，请重试。").to_owned()
                                }
                                ReadPhase::Offline => {
                                    crate::lang::known("连接已断开，等待恢复。").to_owned()
                                }
                                ReadPhase::Unavailable => {
                                    crate::lang::known("消息暂不可用。").to_owned()
                                }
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
                let retry_target = retry_target.clone();
                let ui = ui.clone();
                if data.get_untracked().scope.provenance == Provenance::Live {
                    // Retain the original native virtualization and near-bottom
                    // following behavior using the actual stable message IDs.
                    // Initial opening lands at the last row, not at the first history page.
                    let count = data.with_untracked(|snapshot| {
                        snapshot.selected().map_or(0, |item| item.messages.len())
                    });
                    let row_ui = ui.clone();
                    let history_cap = ui.history_cap;
                    let history_ref = ui.history_ref;
                    // Record the actual visible IDs, never an index that could later
                    // refer to a different row after a history refresh.
                    let seen = signal(Vec::<(String, super::model::MessageId)>::new());
                    let enabled = ui.read_visible.clone();
                    let dispatch = ui.intent_dispatch();
                    let sent = std::cell::RefCell::new(None);
                    effect(move || {
                        let target = data.with(|snapshot| {
                            let item = snapshot.selected()?;
                            let id = item.latest_received.as_ref()?;
                            (item.activity_writable
                                && item.unread.is_some_and(|n| n > 0)
                                && (!narrow() || snapshot.mobile_thread)
                                && lifecycle().name() == "active"
                                && enabled.as_ref().is_some_and(|visible| visible())
                                && seen.with(|ids| {
                                    ids.iter().any(|(cid, mid)| cid == &item.id && mid == id)
                                }))
                            .then(|| (item.id.clone(), id.clone()))
                        });
                        if *sent.borrow() != target {
                            sent.replace(target.clone());
                            if let Some((conversation, id)) = target {
                                dispatch(Intent::ReadThrough { conversation, id });
                            }
                        }
                    });
                    let list = virtual_list(
                        move || {
                            data.with(|snapshot| {
                                snapshot.selected().map_or(0, |item| item.messages.len())
                            })
                        },
                        move |at| {
                            let row_ui = row_ui.clone();
                            // A recycled cell unmounts its prior keyed bubble before
                            // attaching handlers for another message.
                            each(
                                move || row_at(data, at.index()).into_iter().collect::<Vec<_>>(),
                                |row| (row.0.clone(), row.1.id.clone()),
                                move |entry, _| render_row(row_ui.clone(), entry),
                            )
                        },
                    )
                    .keys(move || {
                        data.with(|snapshot| {
                            snapshot
                                .selected()
                                .map(|item| {
                                    item.messages
                                        .iter()
                                        .map(|message| (item.id.clone(), message.id.clone()))
                                        .collect::<Vec<_>>()
                                })
                                .unwrap_or_default()
                        })
                    })
                    .viewability(Viewability {
                        item_visible_threshold: None,
                        view_area_coverage_threshold: Some(Percentage(0.5)),
                    })
                    .on_viewable_items_change(move |rows: &ViewableItems| {
                        seen.set(data.with_untracked(|snapshot| {
                            let Some(item) = snapshot.selected() else {
                                return Vec::new();
                            };
                            rows.indices()
                                .filter_map(|index| item.messages.get(index))
                                .filter(|row| {
                                    !snapshot.own_message(row) && row.delivery == Delivery::Received
                                })
                                .map(|row| (item.id.clone(), row.id.clone()))
                                .collect()
                        }));
                    })
                    .estimated_item_size(px(86.))
                    .initial_scroll_index(count.saturating_sub(1))
                    .follow_end(px(80.))
                    .keyboard_taps(KeyboardTaps::Handled)
                    .content_padding_x(gutter)
                    .content_padding_top(move || history_top(data))
                    .content_padding_bottom(px(14.))
                    .separator(move || view().h(px(if compact(data) { 15. } else { 22. })))
                    .header(stale_notice(ui.clone(), retry_target))
                    .flex_1()
                    .min_h(px(0.))
                    .style_when(
                        move || history_cap.is_some() && narrow() && keyboard_height().0 > 0.,
                        move |style| {
                            style.max_h(move || history_cap.map_or(window().height, |cap| cap()))
                        },
                    );
                    if let Some(history_ref) = history_ref {
                        list.element_ref(&history_ref)
                            .test_id("collaboration-live-history")
                            .into_element()
                    } else {
                        list.into_element()
                    }
                } else {
                    let row_ui = ui.clone();
                    scroll()
                        .flex_1()
                        .px(gutter)
                        .child(
                            view()
                                .gap(move || px(if compact(data) { 15. } else { 22. }))
                                .pt(move || history_top(data))
                                .pb(px(14.))
                                .child(stale_notice(ui, retry_target))
                                .child(each(
                                    move || rows(data),
                                    |entry| (entry.0.clone(), entry.1.id.clone()),
                                    move |entry, _| render_row(row_ui.clone(), entry),
                                )),
                        )
                        .into_element()
                }
            },
        ))
}

type Row = (String, super::model::Message, bool);

fn row_at(data: Signal<ScreenData>, index: usize) -> Option<Row> {
    data.with(|snapshot| {
        let item = snapshot.selected()?;
        let message = item.messages.get(index)?;
        let starts_day = index == 0 || item.messages[index - 1].day_label != message.day_label;
        Some((item.id.clone(), message.clone(), starts_day))
    })
}

fn rows(data: Signal<ScreenData>) -> Vec<Row> {
    data.with(|snapshot| {
        snapshot
            .selected()
            .map(|item| {
                item.messages
                    .iter()
                    .enumerate()
                    .map(|(index, message)| {
                        let starts_day =
                            index == 0 || item.messages[index - 1].day_label != message.day_label;
                        (item.id.clone(), message.clone(), starts_day)
                    })
                    .collect()
            })
            .unwrap_or_default()
    })
}

fn history_top(data: Signal<ScreenData>) -> Points {
    px(if narrow() {
        8.
    } else if compact(data) {
        11.
    } else {
        15.
    })
}

fn stale_notice(ui: Presentation, target: String) -> impl IntoElement {
    let data = ui.data;
    let retry_dispatch = ui.intent_dispatch();
    when(
        move || {
            data.get()
                .selected()
                .is_some_and(|item| item.thread_phase != ReadPhase::Ready)
        },
        move || {
            let send = retry_dispatch.clone();
            let thread_id = target.clone();
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .child(
                    text(crate::lang::known_label(
                        "显示上次读取的消息 · 可能不是最新",
                    ))
                    .flex_1()
                    .text_size(px(12.))
                    .text_color(rgb(MUTED)),
                )
                .child(when(
                    move || {
                        data.get()
                            .selected()
                            .is_some_and(|item| item.thread_phase == ReadPhase::Failed)
                    },
                    move || {
                        let send = send.clone();
                        let target = thread_id.clone();
                        button()
                            .on_press(move || {
                                send(Intent::RetryRead(ReadTarget::Thread(target.clone())))
                            })
                            .px_2()
                            .py_1()
                            .rounded(px(8.))
                            .bg(rgb(TINT))
                            .child(text(crate::lang::known_label("重试")).text_size(px(12.)))
                    },
                ))
        },
    )
}

fn render_row(ui: Presentation, entry: ReadSignal<Row>) -> impl IntoElement {
    let data = ui.data;
    let resolve = ui.resolve_asset;
    let live = data.get_untracked().scope.provenance == Provenance::Live;
    let dispatch = ui.intent_dispatch();
    let resend_dispatch = ui.intent_dispatch();
    let mine = move || data.with(|snapshot| snapshot.own_message(&entry.get().1));
    let clip = move || entry.get().1.attachment;
    let open_file = button()
        .accessibility_label(crate::lang::known_a11y("打开附件"))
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
        .disabled(move || !clip().is_some_and(|file| file.can_open))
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
                view().items_center().child(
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
                                ((window().width.0 - 400.) * 0.80).clamp(280., 650.)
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
                                        text(move || entry.get().1.sender.name)
                                            .text_size(px(13.))
                                            .line_height(px(18.))
                                            .text_color(rgb(0x656975)),
                                    )
                                    .child(
                                        text(move || {
                                            let row = entry.get().1;
                                            crate::local_time::display_unconfirmed(
                                                crate::lang::english() && row.time_at.is_some(),
                                                crate::local_time::display(
                                                    row.time_at,
                                                    row.time_label,
                                                ),
                                            )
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
                                        move || {
                                            narrow()
                                                && !mine()
                                                && entry.get().1.body.chars().count() > 18
                                        },
                                        |s| s.w(|| px((window().width.0 - 80.).max(100.))),
                                    )
                                    .style_when(mine, |s| s.rounded_tr(px(4.)))
                                    .style_when(move || !mine(), |s| s.rounded_tl(px(4.)))
                                    .bg(move || if mine() { rgb(0xffee9c) } else { rgb(0xf4f5f7) })
                                    .child({
                                        let body = text(move || entry.get().1.body)
                                            .text_size(|| px(if narrow() { 14. } else { 15. }))
                                            .line_height(|| px(if narrow() { 22.4 } else { 24. }))
                                            .text_color(rgb(INK));
                                        #[cfg(all(
                                            debug_assertions,
                                            target_os = "linux",
                                            feature = "desktop",
                                            feature = "experimental-enterprise-files"
                                        ))]
                                        let body = if std::env::args()
                                            .any(|arg| arg == "--group-control-fixture")
                                            && matches!(
                                                entry.get_untracked().1.delivery,
                                                Delivery::GroupRecipients {
                                                    confirmed: 1,
                                                    targets: 1,
                                                    ..
                                                }
                                            ) {
                                            crate::low_window_probe!(
                                                "group-fixture-message-body",
                                                body
                                            )
                                        } else {
                                            body
                                        };
                                        body
                                    })
                            },
                        ))
                        .child(when(
                            move || {
                                clip().is_some_and(|file| {
                                    file.kind == AttachmentKind::Image
                                        && file
                                            .picture
                                            .as_ref()
                                            .and_then(|key| resolve(key))
                                            .is_some()
                                })
                            },
                            move || {
                                image(move || {
                                    clip()
                                        .and_then(|file| file.picture)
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
                                            file.kind == AttachmentKind::Image
                                                && file
                                                    .picture
                                                    .as_ref()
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
                                .w(|| {
                                    px(if narrow() {
                                        (window().width.0 - 80.).max(100.)
                                    } else {
                                        345.
                                    })
                                })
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
                                            view()
                                                .absolute()
                                                .bottom(px(6.))
                                                .left(px(0.))
                                                .right(px(0.))
                                                .items_center()
                                                .child(
                                                    view().bg(rgb(0xff6260)).child(
                                                        text(move || {
                                                            match clip().map(|file| file.kind) {
                                                                Some(AttachmentKind::Pdf) => "PDF",
                                                                Some(AttachmentKind::Image) => {
                                                                    crate::lang::known("图片")
                                                                }
                                                                _ => crate::lang::copy(
                                                                    "文件", "File",
                                                                ),
                                                            }
                                                        })
                                                        .text_size(px(10.))
                                                        .line_height(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(0xffffff)),
                                                    ),
                                                ),
                                        ),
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
                                                clip()
                                                    .map(|file| file.size_label)
                                                    .unwrap_or_default()
                                            })
                                            .text_size(px(12.))
                                            .text_color(rgb(MUTED)),
                                        ),
                                )
                                .child(open_file),
                        )
                        .child(when(
                            move || entry.get().1.reactions.is_some_and(|value| value > 0),
                            move || {
                                view()
                                    .px(px(10.))
                                    .py(px(3.))
                                    .rounded_full()
                                    .border_1()
                                    .border_color(rgb(0xe6e7eb))
                                    .child(
                                        text(move || {
                                            format!(
                                                "👍 {}",
                                                entry.get().1.reactions.unwrap_or_default()
                                            )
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
                                button()
                                    .on_press(move || {
                                        let (conversation, row, _) = entry.get_untracked();
                                        send(Intent::RetryMessage {
                                            conversation,
                                            id: row.id,
                                        });
                                    })
                                    .disabled(move || {
                                        !data.get().selected().is_some_and(|item| item.can_compose)
                                    })
                                    .px_2()
                                    .py_1()
                                    .rounded(px(8.))
                                    .bg(rgb(SURFACE))
                                    .child(
                                        text(crate::lang::known_label("核对后重发"))
                                            .text_size(px(12.)),
                                    )
                            },
                        ))
                        .child(when(
                            move || entry.get().1.delivery.label().is_some(),
                            move || {
                                let label = text(move || {
                                    entry
                                        .get()
                                        .1
                                        .delivery
                                        .label_for(crate::lang::english())
                                        .unwrap_or_default()
                                })
                                .text_size(px(11.))
                                .text_color(rgb(MUTED));
                                // Only the real renderer's confirmed synthetic group row
                                // receives this debug rectangle witness. The displayed label,
                                // real receipt count, and existing visible-read path are untouched.
                                #[cfg(all(
                                    debug_assertions,
                                    target_os = "linux",
                                    feature = "desktop",
                                    feature = "experimental-enterprise-files"
                                ))]
                                let label = if std::env::args()
                                    .any(|arg| arg == "--group-control-fixture")
                                    && matches!(
                                        entry.get_untracked().1.delivery,
                                        Delivery::GroupRecipients {
                                            confirmed: 1,
                                            targets: 1,
                                            ..
                                        }
                                    ) {
                                    crate::low_window_probe!(
                                        "group-fixture-confirmed-receipt",
                                        label
                                    )
                                } else {
                                    label
                                };
                                label
                            },
                        )),
                )
                .child(when(mine, move || {
                    avatar(
                        move || {
                            let sender = entry.get().1.sender;
                            (sender.name, sender.picture)
                        },
                        resolve,
                        40.,
                    )
                })),
        )
}
