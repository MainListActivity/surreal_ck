use super::*;
use crate::{lang, ui};
use nsh_base::{button, dialog};
use nsh_core::{element::AnyElement, prelude::*};
use std::rc::Rc;

/// 工厂在成员/入会实例/媒体源变化时重建；返回的原生元素由 NSH 管理生命周期。
pub type VideoSlot = Rc<dyn Fn(&str, &str, Source) -> AnyElement>;

pub fn placeholder_video(member: &str, _join: &str, source: Source) -> AnyElement {
    view()
        .min_h(px(110.0))
        .items_center()
        .justify_center()
        .child({
            let member = member.to_owned();
            text(move || {
                if lang::english() {
                    format!("{member} · {} video coming soon", source.label_for(true))
                } else {
                    format!("{member} · {}画面即将推出", source.label_for(false))
                }
            })
        })
        .into_element()
}

type Send = Rc<dyn Fn(MeetingCommand) -> bool>;

pub fn privacy_controls(
    state: MeetingState,
    send: impl Fn(MeetingCommand) + Clone + 'static,
) -> impl IntoElement {
    let expanded = signal(false);
    let occupied = move || {
        Source::ALL
            .into_iter()
            .filter(|source| state.get().device(*source) != DeviceState::Off)
            .collect::<Vec<_>>()
    };
    let stop_all = send.clone();
    let stop_one = send;
    view()
        .style_when(move || occupied().is_empty(), |style| style.hidden())
        .gap_2()
        .child(
            button()
                .on_press(move || expanded.set(!expanded.get_untracked()))
                .px_3()
                .py_2()
                .rounded(px(12.0))
                .bg(move || nsh_base::theme().destructive)
                .child(
                    text(move || {
                        occupied()
                            .into_iter()
                            .map(|source| source.label_for(lang::english()))
                            .collect::<Vec<_>>()
                            .join(" · ")
                    })
                    .text_color(rgb(0xFFFFFF).to_hsla()),
                ),
        )
        .child(when(
            move || expanded.get() && !occupied().is_empty(),
            move || {
                let stop_all = stop_all.clone();
                let stop_one = stop_one.clone();
                ui::card()
                    .child(each(
                        occupied,
                        |source| *source,
                        move |source, _| {
                            let stop_one = stop_one.clone();
                            let source = source.get_untracked();
                            let stop = match source {
                                Source::Mic => lang::label("关闭麦克风", "Turn off microphone"),
                                Source::Camera => lang::label("关闭摄像头", "Turn off camera"),
                                Source::Screen => lang::label("停止共享", "Stop sharing"),
                            };
                            view()
                                .gap_1()
                                .child(ui::note(move || {
                                    format!(
                                        "{} · {}",
                                        source.label_for(lang::english()),
                                        state.get().device(source).label_for(lang::english())
                                    )
                                }))
                                .child(ui::reactive_danger(
                                    stop,
                                    move || state.get().device(source) == DeviceState::Stopping,
                                    move || {
                                        let command = match source {
                                            Source::Screen => MeetingCommand::StopShare,
                                            _ => MeetingCommand::SetDevice { source, on: false },
                                        };
                                        state.prepare(&command);
                                        stop_one(command);
                                    },
                                ))
                        },
                    ))
                    .child(ui::reactive_danger(
                        lang::label("停止全部媒体", "Stop all media"),
                        || false,
                        move || {
                            for source in occupied() {
                                let command = match source {
                                    Source::Screen => MeetingCommand::StopShare,
                                    _ => MeetingCommand::SetDevice { source, on: false },
                                };
                                state.prepare(&command);
                                stop_all(command);
                            }
                        },
                    ))
            },
        ))
}

#[cfg(test)]
pub fn meeting_page(
    state: MeetingState,
    send: impl Fn(MeetingCommand) + Clone + 'static,
    video: VideoSlot,
) -> impl IntoElement {
    let member_id = state.get().local_member.unwrap_or_else(|| "local".into());
    state.apply(MeetingUpdate::LocalMember(member_id.clone()));
    let room_receipt = signal(None);
    // Existing isolated MockMeeting tests supply snapshots directly rather
    // than through the production identity event pump.
    effect(move || {
        let view = state.get();
        let next = view
            .room
            .as_ref()
            .and_then(|room| RoomReceipt::from_snapshot(1, 1, room, &view));
        room_receipt.set(next);
    });
    meeting_page_in_shell(
        state,
        move |command| {
            state.prepare(&command);
            send(command);
            true
        },
        video,
        signal(false),
        EntryContext {
            scope: signal(Some(MeetingUiScope {
                identity_epoch: 1,
                actor_generation: 1,
                workspace: "isolated-fixture".into(),
                member_id,
            })),
            prejoin: signal(None),
            pending: signal(None),
            room_receipt,
            invites_ready: signal(true),
            marker: false,
        },
        || true,
        || {},
    )
}

pub fn meeting_page_in_shell(
    state: MeetingState,
    send: impl Fn(MeetingCommand) -> bool + Clone + 'static,
    video: VideoSlot,
    minimized: Signal<bool>,
    entry: EntryContext,
    visible: impl Fn() -> bool + Copy + 'static,
    return_to_messages: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    let prejoin = entry.prejoin;
    let scope = entry.scope;
    let pending_entry = entry.pending;
    let valid_request = move |request: &PrejoinRequest| {
        visible()
            && pending_entry.get().is_none()
            && state.get().can_enter()
            && request.valid_for(scope.get().as_ref(), &state.get())
    };
    #[cfg(all(
        feature = "experimental-enterprise-meeting",
        any(target_os = "linux", target_os = "macos", target_os = "windows")
    ))]
    let prejoin_media = super::prejoin::PrejoinMedia::new();
    #[cfg(all(
        feature = "experimental-enterprise-meeting",
        any(target_os = "linux", target_os = "macos", target_os = "windows")
    ))]
    effect(move || {
        if !prejoin.get().as_ref().is_some_and(valid_request) {
            prejoin_media.stop();
        }
    });
    let testing_devices = move || {
        #[cfg(all(
            feature = "experimental-enterprise-meeting",
            any(target_os = "linux", target_os = "macos", target_os = "windows")
        ))]
        {
            prejoin_media.active()
        }
        #[cfg(not(all(
            feature = "experimental-enterprise-meeting",
            any(target_os = "linux", target_os = "macos", target_os = "windows")
        )))]
        {
            false
        }
    };
    let send: Send = Rc::new(move |cmd| {
        let current = state.get();
        let starts_room = matches!(
            &cmd,
            MeetingCommand::Create | MeetingCommand::CreateFor { .. } | MeetingCommand::Join { .. }
        );
        let addresses_room = matches!(
            &cmd,
            MeetingCommand::Invite { .. }
                | MeetingCommand::RetryEdge { .. }
                | MeetingCommand::StartShare
                | MeetingCommand::SetDevice { on: true, .. }
                | MeetingCommand::Leave
                | MeetingCommand::End
        );
        if (starts_room && !scope.get_untracked().is_some_and(|s| s.matches(&current)))
            || (addresses_room && !entry.active_room(&current))
        {
            return false;
        }
        // The presentation sender prepares and enqueues under its actual
        // generation gate. Device stop remains available during transitions.
        send(cmd)
    });
    let code = signal(String::new());
    let invite_open = signal(false);
    let selected = signal(Vec::<String>::new());
    let confirm = signal(false);
    let shared = signal(None::<(String, String)>);
    let retry = signal(None::<MeetingCommand>);
    let dispatch_notice = signal(false);
    let join_with_mic = signal(false);
    let share_open = signal(false);
    let share_screen_tab = signal(false);
    let share_selected = signal(false);
    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    if entry.marker {
        effect(move || {
            let value = code.get();
            eprintln!(
                "meeting-fixture:code-length={}:valid={}",
                value.len(),
                super::formal::normalized_code(&value).is_some()
            );
        });
        effect(move || eprintln!("meeting-fixture:mic-choice={}", join_with_mic.get()));
        effect(move || eprintln!("meeting-fixture:end-confirm={}", confirm.get()));
    }
    let previous_scope = stored(scope.get_untracked());
    effect(move || {
        let current = state.get();
        let next_scope = scope.get();
        let changed = previous_scope.replace(next_scope.clone()) != next_scope;
        if changed || next_scope.is_none() {
            code.set(String::new());
            prejoin.set(None);
            join_with_mic.set(false);
            pending_entry.set(None);
            retry.set(None);
            dispatch_notice.set(false);
            invite_open.set(false);
            selected.set(Vec::new());
            confirm.set(false);
            shared.set(None);
            share_open.set(false);
            share_selected.set(false);
        } else if prejoin.get().as_ref().is_some_and(|r| {
            !visible() || !current.can_enter() || !r.valid_for(next_scope.as_ref(), &current)
        }) {
            prejoin.set(None);
            join_with_mic.set(false);
        }
    });
    let can_open_prejoin = move || {
        let current = state.get();
        visible()
            && pending_entry.get().is_none()
            && current.can_enter()
            && scope.get().is_some_and(|s| s.matches(&current))
    };
    let open_prejoin = move |command| {
        let current = state.get();
        if visible()
            && pending_entry.get_untracked().is_none()
            && current.can_enter()
            && let Some(scope) = scope.get_untracked().filter(|s| s.matches(&current))
        {
            join_with_mic.set(false);
            prejoin.set(Some(PrejoinRequest::new(scope, &current, command)));
        }
    };
    let request: Send = {
        let send = send.clone();
        Rc::new(move |cmd| {
            let dismiss = matches!(&cmd, MeetingCommand::DismissError);
            let accepted = send(cmd.clone());
            dispatch_notice.set(!accepted && !dismiss);
            if accepted && !dismiss {
                retry.set(Some(cmd));
            } else if !accepted {
                retry.set(None);
            }
            accepted
        })
    };
    let preflight_send = request.clone();
    let stop_share = request.clone();
    let error_send = request.clone();
    let dismiss = request.clone();
    let active_send = request.clone();
    let device_send = request.clone();
    let dock_send = request.clone();
    effect(move || {
        let current = state.get();
        if let Some(pending) = pending_entry.get() {
            if !pending.request.valid_for(scope.get().as_ref(), &current)
                || current.error.is_some()
                || current.capability != Capability::Available
            {
                pending_entry.set(None);
            } else if entry.active_room(&current) {
                pending_entry.set(None);
                let same_room = match &pending.request.command {
                    MeetingCommand::Join { room_code } => current
                        .room
                        .as_ref()
                        .is_some_and(|room| &room.room_code == room_code),
                    MeetingCommand::Create | MeetingCommand::CreateFor { .. } => true,
                    _ => false,
                };
                if pending.microphone && same_room {
                    request(MeetingCommand::SetDevice {
                        source: Source::Mic,
                        on: true,
                    });
                }
            }
        }
        if !entry.active_room(&current) && minimized.get() {
            minimized.set(false);
        }
    });
    view()
        .w_full()
        .gap(px(12.))
        .child(super::formal::heading())
        .child(when(
            move || dispatch_notice.get(),
            || ui::notice(|| lang::copy("当前会议连接未确认，未能提交该操作。请稍后重试。", "The meeting connection is unconfirmed. The action was not submitted. Try again shortly.").into()),
        ))
        .child(each(
            move || {
                Source::ALL
                    .into_iter()
                    .filter(|s| state.get().device(*s) == DeviceState::StopUnconfirmed)
                    .collect::<Vec<_>>()
            },
            |s| *s,
            |source, _| {
                ui::note(move || {
                    if lang::english() { format!(
                        "Privacy warning: {} stop is not confirmed. Check your system device indicator.",
                        source.get().label_for(lang::english())
                    ) } else { format!(
                        "隐私告警：{}停止未确认，请检查系统设备指示灯。",
                        source.get().label_for(lang::english())
                    ) }
                })
            },
        ))
        .child(when(
            move || state.get().notice.is_some(),
            move || ui::note(move || display_actor_message(lang::english(), &state.get().notice.unwrap_or_default())),
        ))
        .child(when(
            move || state.get().error.is_some(),
            move || {
                let error_send = error_send.clone();
                let dismiss = dismiss.clone();
                ui::card()
                    .child(text(move || {
                        state.get().error.map(|e| e.message_for(lang::english())).unwrap_or_default()
                    }))
                    .child(when(
                        move || {
                            matches!(state.get().error, Some(MeetingError::Retryable { .. }))
                                && retry.get().is_some()
                        },
                        move || {
                            let send = error_send.clone();
                            ui::reactive_action(
                                lang::label("重试", "Retry"),
                                || false,
                                move || {
                                    if let Some(cmd) = retry.get() {
                                        match cmd {
                                            MeetingCommand::Create
                                            | MeetingCommand::CreateFor { .. }
                                            | MeetingCommand::Join { .. } => {
                                                open_prejoin(cmd);
                                            }
                                            _ => {
                                                send(cmd);
                                            }
                                        }
                                    }
                                },
                            )
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "关闭提示", lang::label("关闭提示", "Dismiss notice"),
                        || false,
                        move || {
                            dismiss(MeetingCommand::DismissError);
                        },
                    ))
            },
        ))
        .child(when(
            move || !entry.active_room(&state.get()),
            move || {
                view()
                    .gap_3()
                    .child(when(
                        move || state.get().capability != Capability::Available,
                        move || {
                            ui::note(move || match state.get().capability {
                                Capability::Available => String::new(),
                                Capability::Unavailable { reason } => reason.message_for(lang::english()).into(),
                            })
                        },
                    ))
                    .child(super::formal::entry(
                        state,
                        code,
                        can_open_prejoin,
                        move || open_prejoin(MeetingCommand::Create),
                        move |room_code| open_prejoin(MeetingCommand::Join { room_code }),
                    ))
                    .child(when(
                        move || pending_entry.get().is_some(),
                        || ui::notice(|| lang::copy("正在等待会议请求确认；确认前不能再次发起或加入。", "Waiting for the meeting request to be confirmed. Do not start or join again until confirmed.").into()),
                    ))
                    .child(ui::reactive_section_label(lang::label("进行中 · 本机", "In progress · This device")))
                    .child(ui::card().child(ui::note(move || {
                        let current = state.get();
                        if current.stopping {
                            lang::copy("正在结束本机会议状态，等待确认。", "Ending the meeting state on this device; waiting for confirmation.").into()
                        } else if current.room.is_some() {
                            lang::copy("本机会议状态尚未确认。", "The meeting state on this device is not confirmed.").into()
                        } else {
                            crate::first_screen::NO_LIVE_MEETINGS.into()
                        }
                    })))
                    .child(ui::reactive_section_label(lang::label("收到的邀请", "Received invitations")))
                    .child(when(
                        move || scope.get().is_none(),
                        || ui::note(|| lang::copy("当前工作区邀请尚未确认。", "Invitations for the current workspace are not confirmed yet.").into()),
                    ))
                    .child(when(
                        move || scope.get().is_some() && !entry.invites_ready.get(),
                        || ui::note(|| lang::copy("等待当前工作区收到的邀请。", "Waiting for invitations for the current workspace.").into()),
                    ))
                    .child(when(
                        move || {
                            scope.get().is_some()
                                && entry.invites_ready.get()
                                && state.get().invitations.is_empty()
                        },
                        || ui::note(|| lang::copy("暂无收到的邀请", "No invitations received").into()),
                    ))
                    .child(each(
                        move || {
                            if scope.get().is_some() && entry.invites_ready.get() {
                                state.get().invitations
                            } else {
                                Vec::new()
                            }
                        },
                        |i| i.room_code.clone(),
                        move |invitation, _| {
                            ui::card()
                                .child(text(move || {
                                    let i = invitation.get();
                                    if lang::english() { format!(
                                        "{} invited you to join · {} · {}",
                                        i.host_name, i.room_code, i.expiry_for(lang::english())
                                    ) } else { format!(
                                        "{} 邀请你加入 · {} · {}",
                                        i.host_name, i.room_code, i.expiry_for(lang::english())
                                    ) }
                                }))
                                .child(super::formal::action_button(
                                    lang::label("接受邀请并加入", "Accept invitation and join"),
                                    lang::label("接受邀请并加入", "Accept invitation and join"),
                                    true,
                                    move || !can_open_prejoin(),
                                    move || {
                                        let current = invitation.get();
                                        if entry.invites_ready.get_untracked()
                                            && state.get().invitations.contains(&current)
                                        {
                                            open_prejoin(MeetingCommand::Join {
                                                room_code: current.room_code,
                                            });
                                        }
                                    },
                                ))
                        },
                    ))
                    .child(ui::reactive_section_label(lang::label("最近结束", "Recently ended")))
                    .child(ui::card().child(text(move || {
                        if scope.get().is_none() {
                            return lang::copy("当前工作区会议记录尚未确认。", "Meeting history for the current workspace is not confirmed yet.").into();
                        }
                        let rooms = state.get().recently_ended;
                        if rooms.is_empty() {
                            lang::copy("暂无会议记录", "No meeting history").into()
                        } else {
                            rooms.join("\n")
                        }
                    })))
            },
        ))
        .child(each(
            move || {
                prejoin
                    .get()
                    .filter(valid_request)
                    .into_iter()
                    .collect::<Vec<_>>()
            },
            |request| request.key(),
            move |request, _| {
                let expected = request.get_untracked();
                let enter = preflight_send.clone();
                let to_cancel = expected.clone();
                let cancel: Rc<dyn Fn()> = Rc::new(move || {
                    if prejoin.get_untracked().as_ref() == Some(&to_cancel) {
                        prejoin.set(None);
                        join_with_mic.set(false);
                    }
                });
                let close = cancel.clone();
                let toggle_request = expected.clone();
                let confirm_request = expected.clone();
                let disable_request = expected.clone();
                let title_request = expected.clone();
                let title = move || title_request.title(&state.get(), lang::english());
                let body = view()
                    .gap(px(12.))
                    .child(super::formal::prejoin_stage())
                    .child(ui::note(|| lang::copy("设备检测仅在本机运行，不会发起会议。", "Device checks run only on this device and do not start a meeting.").into()));
                #[cfg(all(
                    feature = "experimental-enterprise-meeting",
                    any(target_os = "linux", target_os = "macos", target_os = "windows")
                ))]
                let body = body.child(prejoin_media.controls(!entry.marker && !cfg!(test)));
                let body = body.child(when(
                    || cfg!(any(target_os = "macos", target_os = "windows")),
                    permissions_settings,
                ));
                let footer = view()
                    .flex_row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        button()
                            .accessibility_label(super::formal::accessible(lang::label("切换入会时的麦克风状态", "Change microphone setting for joining")))
                            .on_press(move || {
                                if valid_request(&toggle_request)
                                    && prejoin.get_untracked().as_ref() == Some(&toggle_request)
                                {
                                    join_with_mic.set(!join_with_mic.get_untracked());
                                }
                            })
                            .h(px(44.))
                            .w(px(160.))
                            .style_when(crate::shell::narrow, |s| s.w_full())
                            .px(px(12.))
                            .rounded(px(10.))
                            .bg(rgb(0xf5f6f8))
                            .items_center()
                            .justify_center()
                            .child(text(move || {
                                if join_with_mic.get() {
                                    lang::copy("入会时开启麦克风", "Join with mic on")
                                } else {
                                    lang::copy("静音入会", "Join muted")
                                }
                            })),
                    )
                    .child(super::formal::action_button(
                        lang::label("取消", "Cancel"),
                        lang::label("取消", "Cancel"),
                        false,
                        || false,
                        move || cancel(),
                    ))
                    .child(super::formal::action_button(
                        lang::label("确认入会", "Confirm and join"),
                        lang::label("确认入会", "Confirm and join"),
                        true,
                        move || {
                            !valid_request(&disable_request)
                                || prejoin.get().as_ref() != Some(&disable_request)
                                || testing_devices()
                        },
                        move || {
                            if valid_request(&confirm_request)
                                && prejoin.get_untracked().as_ref() == Some(&confirm_request)
                                && !testing_devices()
                            {
                                let mic = join_with_mic.get_untracked();
                                prejoin.set(None);
                                join_with_mic.set(false);
                                // A stale generation may have been replaced
                                // before the UI sees its next actor event. Only
                                // an accepted enqueue can put this request in
                                // the waiting-for-authoritative-room state.
                                if enter(confirm_request.command.clone()) {
                                    pending_entry.set(Some(PendingEntry {
                                        request: confirm_request.clone(),
                                        microphone: mic,
                                    }));
                                }
                            }
                        },
                    ));
                super::formal::prejoin_frame(title, entry.marker, body, footer, move || close())
            },
        ))
        .child(when(
            move || state.get().active() && !entry.active_room(&state.get()),
            || ui::note(|| lang::copy("工作区身份正在切换，等待本机会议状态确认。", "Switching workspace identity; waiting for the meeting state on this device to be confirmed.").into()),
        ))
        .child(when(
            move || entry.active_room(&state.get()) && !minimized.get(),
            move || {
                let send = active_send.clone();
                let invite_send = send.clone();
                let leave = send.clone();
                let end = send.clone();
                let rail_send = send.clone();
                let video = video.clone();
                let rail_video = video.clone();
                view()
                    .gap_3()
                    .child(when(
                        move || super::formal::edge_notice(&state.get(), false).is_some(),
                        move || {
                            view()
                                .p(px(12.))
                                .rounded(px(10.))
                                .bg(rgb(0xfff6d3))
                                .child(text(move || {
                                    super::formal::edge_notice(&state.get(), lang::english()).unwrap_or_default()
                                }))
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "返回消息", lang::label("返回消息", "Back to messages"),
                        || false,
                        move || {
                            minimized.set(true);
                            return_to_messages();
                        },
                    ))
                    .child(
                        text(move || {
                            state
                                .get()
                                .room
                                .map(|r| {
                                    if lang::english() { format!("Meeting code: {} (select and copy to send to invited participants)", r.room_code) } else { format!("会议号：{}（可选中复制后发送给受邀成员）", r.room_code) }
                                })
                                .unwrap_or_default()
                        })
                        .selectable(true),
                    )
                    .child(ui::reactive_secondary(
                        "邀请成员", lang::label("邀请成员", "Invite members"),
                        || false,
                        move || {
                            selected.set(vec![]);
                            invite_open.set(true);
                        },
                    ))
                    .child(when(
                        move || invite_open.get(),
                        move || {
                            let invite_send = invite_send.clone();
                            ui::card()
                                .child(text(lang::label("选择工作区成员", "Select workspace members")))
                                .child(each(
                                    move || {
                                        let v = state.get();
                                        v.contacts
                                            .into_iter()
                                            .filter(|c| {
                                                !v.room.as_ref().is_some_and(|r| {
                                                    r.members
                                                        .iter()
                                                        .any(|m| m.member_id == c.member_id)
                                                })
                                            })
                                            .collect::<Vec<_>>()
                                    },
                                    |c| c.member_id.clone(),
                                    move |contact, _| {
                                        button()
                                            .on_press(move || {
                                                let id = contact.get().member_id;
                                                let mut ids = selected.get();
                                                if ids.contains(&id) {
                                                    ids.retain(|i| i != &id);
                                                } else {
                                                    ids.push(id);
                                                }
                                                selected.set(ids);
                                            })
                                            .child(text(move || {
                                                let c = contact.get();
                                                format!(
                                                    "{} {}",
                                                    if selected.get().contains(&c.member_id) {
                                                        "☑"
                                                    } else {
                                                        "☐"
                                                    },
                                                    c.name
                                                )
                                            }))
                                    },
                                ))
                                .child(ui::reactive_action(
                                    lang::label("发送邀请", "Send invitation"),
                                    move || selected.get().is_empty(),
                                    move || {
                                        if let Some(r) = state.get().room {
                                            invite_send(MeetingCommand::Invite {
                                                room_id: r.room_id,
                                                member_ids: selected.get(),
                                            });
                                        }
                                        invite_open.set(false);
                                    },
                                ))
                                .child(ui::reactive_secondary(
                                    "取消邀请", lang::label("取消邀请", "Cancel invitation"),
                                    || false,
                                    move || invite_open.set(false),
                                ))
                        },
                    ))
                    .child(
                        view()
                            .flex_row()
                            .flex_wrap()
                            .gap_3()
                            .p_4()
                            .rounded(px(18.0))
                            .bg(rgb(0x222222))
                            .text_color(rgb(0xFAF9F6))
                            .child(
                                view()
                                    .flex_1()
                                    .min_w(|| px(if crate::shell::narrow() { 0. } else { 240. }))
                                    .min_h(|| px(if crate::shell::narrow() { 112. } else { 177. }))
                                    .child(text(move || {
                                        let v = state.get();
                                        if v.suppress_screen_playback() {
                                            lang::copy("你正在共享。此处已暂停显示共享画面。", "You are sharing. The shared screen preview is paused here.")
                                        } else if v
                                            .room
                                            .is_some_and(|r| r.members.iter().any(|m| m.sharing))
                                        {
                                            lang::copy("共享优先 · 选择共享人", "Screen sharing · Choose a presenter")
                                        } else {
                                            lang::copy("会议舞台 · 暂无屏幕共享", "Meeting stage · No screen sharing")
                                        }
                                    }))
                                    .child(when(
                                        move || {
                                            state.get().room.as_ref().is_some_and(|r| {
                                                !r.members.iter().any(|m| m.sharing)
                                            }) && !state.get().suppress_screen_playback()
                                        },
                                        move || {
                                            view()
                                                .flex_1()
                                                .items_center()
                                                .justify_center()
                                                .gap(px(10.))
                                                .child(
                                                    text(move || {
                                                        state
                                                            .get()
                                                            .room
                                                            .and_then(|r| {
                                                                r.members
                                                                    .into_iter()
                                                                    .find(|m| m.is_local)
                                                            })
                                                            .map_or_else(
                                                                || lang::copy("本机成员信息未确认", "Local member information is not confirmed").to_owned(),
                                                                |member| {
                                                                    if lang::english() { format!(
                                                                        "{} · You",
                                                                        member.display_name_for(lang::english())
                                                                    ) } else { format!(
                                                                        "{} · 本人",
                                                                        member.display_name_for(lang::english())
                                                                    ) }
                                                                },
                                                            )
                                                    })
                                                    .text_size(px(18.))
                                                    .font_weight(FontWeight::SEMIBOLD),
                                                )
                                        },
                                    ))
                                    .child(each(
                                        move || {
                                            let v = state.get();
                                            if v.suppress_screen_playback() {
                                                return Vec::new();
                                            }
                                            v.room
                                                .map(|r| {
                                                    let shares: Vec<_> = r
                                                        .members
                                                        .into_iter()
                                                        .filter(|m| m.sharing && !m.is_local)
                                                        .collect();
                                                    let choice = shared.get();
                                                    shares
                                                        .iter()
                                                        .find(|m| {
                                                            choice.as_ref()
                                                                == Some(&(
                                                                    m.member_id.clone(),
                                                                    m.join_id.clone(),
                                                                ))
                                                        })
                                                        .or(shares.first())
                                                        .cloned()
                                                        .into_iter()
                                                        .collect::<Vec<_>>()
                                                })
                                                .unwrap_or_default()
                                        },
                                        |m| (m.member_id.clone(), m.join_id.clone()),
                                        move |m, _| {
                                            let member = m.get();
                                            view()
                                                .child(text(move || { let m = m.get(); if lang::english() { format!("{} is sharing", m.display_name_for(true)) } else { format!("{} 正在共享", m.display_name_for(false)) } }))
                                                .child(video(
                                                    &member.member_id,
                                                    &member.join_id,
                                                    Source::Screen,
                                                ))
                                        },
                                    ))
                                    .child(each(
                                        move || {
                                            let v = state.get();
                                            if v.suppress_screen_playback() {
                                                return Vec::new();
                                            }
                                            v.room
                                                .map(|r| {
                                                    r.members
                                                        .into_iter()
                                                        .filter(|m| m.sharing && !m.is_local)
                                                        .collect::<Vec<_>>()
                                                })
                                                .unwrap_or_default()
                                        },
                                        |m| (m.member_id.clone(), m.join_id.clone()),
                                        move |m, _| {
                                            button()
                                                .on_press(move || {
                                                    let m = m.get();
                                                    shared.set(Some((m.member_id, m.join_id)));
                                                })
                                                .child(text(move || {
                                                    if lang::english() { format!("View {}’s shared screen", m.get().display_name_for(lang::english())) } else { format!("观看 {} 的共享", m.get().display_name_for(lang::english())) }
                                                }))
                                        },
                                    )),
                            )
                            .child(
                                view()
                                    .w(px(230.0))
                                    .style_when(crate::shell::narrow, |s| s.w_full())
                                    .gap_2()
                                    .child(each(
                                        move || {
                                            state
                                                .get()
                                                .room
                                                .map(|r| {
                                                    r.members
                                                        .into_iter()
                                                        .take(4)
                                                        .collect::<Vec<_>>()
                                                })
                                                .unwrap_or_default()
                                        },
                                        |m| (m.member_id.clone(), m.join_id.clone()),
                                        move |member, _| {
                                            let send = rail_send.clone();
                                            let video = rail_video.clone();
                                            view()
                                                .p_2()
                                                .border_1()
                                                .border_color(rgb(0x555555))
                                                .rounded(px(8.0))
                                                .child(text(move || {
                                                    let m = member.get();
                                                    format!(
                                                        "{}{}{}",
                                                        m.display_name_for(lang::english()),
                                                        if m.is_host {
                                                            lang::copy(" · 主持人", " · Host")
                                                        } else {
                                                            ""
                                                        },
                                                        if m.is_local { lang::copy(" · 本人", " · You") } else { "" }
                                                    )
                                                }))
                                                .child(text(move || {
                                                    let m = member.get();
                                                    if m.is_local {
                                                        if lang::english() { format!(
                                                            "Microphone: {} · Camera: {}",
                                                            m.mic.label_for(lang::english()),
                                                            m.camera.label_for(lang::english())
                                                        ) } else { format!(
                                                            "麦克风{} · 摄像头{}",
                                                            m.mic.label_for(lang::english()),
                                                            m.camera.label_for(lang::english())
                                                        ) }
                                                    } else {
                                                        if lang::english() { format!(
                                                            "Microphone: {} · Camera: {}",
                                                            super::formal::observed_media(m.mic, lang::english()),
                                                            super::formal::observed_media(m.camera, lang::english())
                                                        ) } else { format!(
                                                            "麦克风：{} · 摄像头：{}",
                                                            super::formal::observed_media(m.mic, lang::english()),
                                                            super::formal::observed_media(m.camera, lang::english())
                                                        ) }
                                                    }
                                                }))
                                                .child(text(move || member.get().edge.label_for(lang::english())))
                                                .child(when(
                                                    move || member.get().camera == DeviceState::On,
                                                    move || {
                                                        let m = member.get();
                                                        video(
                                                            &m.member_id,
                                                            &m.join_id,
                                                            Source::Camera,
                                                        )
                                                    },
                                                ))
                                                .child(when(
                                                    move || {
                                                        !member.get().is_local
                                                            && member.get().edge.can_retry()
                                                    },
                                                    move || {
                                                        let send = send.clone();
                                                        view().w_full().mt(px(4.)).child(
                                                            super::formal::action_button(
                                                                lang::label("重试连接", "Retry connection"),
                                                                lang::label("重试连接", "Retry connection"),
                                                                false,
                                                                || false,
                                                                move || {
                                                                    let m = member.get();
                                                                    send(
                                                                        MeetingCommand::RetryEdge {
                                                                            member_id: m.member_id,
                                                                            join_id: m.join_id,
                                                                        },
                                                                    );
                                                                },
                                                            ),
                                                        )
                                                    },
                                                ))
                                        },
                                    )),
                            ),
                    )
                    .child(text(move || {
                        if lang::english() { format!(
                            "Participants: {} / 4",
                            state.get().room.map(|r| r.members.len()).unwrap_or(0)
                        ) } else { format!(
                            "参会人数：{} / 4",
                            state.get().room.map(|r| r.members.len()).unwrap_or(0)
                        ) }
                    }))
                    .child(
                        view()
                            .flex_row()
                            .flex_wrap()
                            .gap(px(8.))
                            .child(super::formal::action_button(
                                lang::label("离开会议", "Leave meeting"),
                                lang::label("离开会议", "Leave meeting"),
                                false,
                                || false,
                                move || {
                                    leave(MeetingCommand::Leave);
                                },
                            ))
                            .child(when(
                                move || state.get().is_host(),
                                move || {
                                    super::formal::action_button(
                                        lang::label("结束会议（全体）", "End meeting for everyone"),
                                        lang::label("结束会议（全体）", "End meeting for everyone"),
                                        false,
                                        || false,
                                        move || confirm.set(true),
                                    )
                                },
                            )),
                    )
                    .child(when(
                        move || confirm.get() && state.get().is_host(),
                        move || {
                            let end = end.clone();
                            dialog().on_cancel(move || confirm.set(false)).child(
                                ui::card()
                                    .child(text(lang::label("确认结束全体会议？所有成员将离开。", "End the meeting for everyone? All participants will leave.")))
                                    .child(ui::reactive_action(
                                        lang::label("确认结束", "Confirm end"),
                                        || false,
                                        move || {
                                            confirm.set(false);
                                            end(MeetingCommand::End);
                                        },
                                    ))
                                    .child(ui::reactive_secondary(
                                        "取消结束", lang::label("取消结束", "Cancel end"),
                                        || false,
                                        move || confirm.set(false),
                                    )),
                            )
                        },
                    ))
            },
        ))
        .child(when(
            move || state.get().local_sharing() && !minimized.get(),
            move || {
                let send = stop_share.clone();
                view()
                    .flex_row()
                    .justify_between()
                    .items_center()
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(rgb(0xF5C542))
                    .text_color(rgb(0x161513))
                    .child(text(lang::label("你正在共享屏幕", "You are sharing your screen")))
                    .child(ui::reactive_secondary(
                        "停止共享", lang::label("停止共享", "Stop sharing"),
                        move || state.get().device(Source::Screen) == DeviceState::Stopping,
                        move || {
                            send(MeetingCommand::StopShare);
                        },
                    ))
            },
        ))
        .child(when(
            move || share_open.get() && entry.active_room(&state.get()) && !minimized.get(),
            move || {
                let send = device_send.clone();
                dialog().on_cancel(move || share_open.set(false)).child(
                    ui::card()
                        .child(ui::reactive_page_title(lang::label("选择共享内容", "Choose what to share")))
                        .child(
                            view()
                                .flex_row()
                                .gap_2()
                                .child(ui::reactive_segment(
                                    lang::label("窗口", "Window"),
                                    move || !share_screen_tab.get(),
                                    move || {
                                        share_screen_tab.set(false);
                                        share_selected.set(false);
                                    },
                                ))
                                .child(ui::reactive_segment(
                                    lang::label("整个屏幕", "Entire screen"),
                                    move || share_screen_tab.get(),
                                    move || {
                                        share_screen_tab.set(true);
                                    },
                                )),
                        )
                        .child(when(
                            move || !share_screen_tab.get(),
                            || ui::note(|| lang::copy("当前设备仅支持共享屏幕。", "This device supports screen sharing only.").into()),
                        ))
                        .child(when(
                            move || share_screen_tab.get(),
                            move || {
                                view()
                                    .gap_2()
                                    .child(ui::note(|| {
                                        lang::copy("你的通知和打开的内容可能对参会者可见。", "Your notifications and open content may be visible to participants.").into()
                                    }))
                                    .child(
                                        button()
                                            .on_press(move || {
                                                share_selected.set(!share_selected.get_untracked())
                                            })
                                            .child(text(move || {
                                                if share_selected.get() {
                                                    if lang::english() { format!("Selected · {}", screen_name_for(lang::english())) } else { format!("已选择 · {}", screen_name_for(lang::english())) }
                                                } else {
                                                    screen_name_for(lang::english()).into()
                                                }
                                            })),
                                    )
                            },
                        ))
                        .child(
                            view()
                                .flex_row()
                                .gap_2()
                                .child(ui::reactive_secondary(
                                    "取消共享", lang::label("取消共享", "Cancel sharing"),
                                    || false,
                                    move || share_open.set(false),
                                ))
                                .child(ui::reactive_action(
                                    lang::label("开始共享", "Start sharing"),
                                    move || {
                                        !share_selected.get() || !entry.active_room(&state.get())
                                    },
                                    move || {
                                        share_open.set(false);
                                        send(MeetingCommand::StartShare);
                                    },
                                )),
                        ),
                )
            },
        ))
        .child(
            view()
                .flex_row()
                .flex_wrap()
                .gap_2()
                .style_when(
                    move || {
                        (!entry.active_room(&state.get())
                            && !Source::ALL
                                .iter()
                                .any(|source| state.get().device(*source) != DeviceState::Off))
                            || minimized.get()
                    },
                    |style| style.hidden(),
                )
                .child(each(
                    move || Source::ALL.to_vec(),
                    |s| *s,
                    move |source, _| {
                        let send = dock_send.clone();
                        button()
                            .disabled(move || {
                                let v = state.get();
                                let s = source.get();
                                v.capability != Capability::Available
                                    || v.stopping
                                    || v.device(s).pending()
                                    || (v.device(s) == DeviceState::Off && !entry.active_room(&v))
                                    || (s == Source::Screen && !v.active())
                            })
                            .on_press(move || {
                                let source = source.get();
                                let v = state.get();
                                let on = v.device(source) == DeviceState::Off
                                    && !(source == Source::Screen && v.local_sharing());
                                if on && !entry.active_room(&v) {
                                    return;
                                }
                                if source == Source::Screen && on {
                                    share_screen_tab.set(false);
                                    share_selected.set(false);
                                    share_open.set(true);
                                    return;
                                }
                                send(match source {
                                    Source::Screen => MeetingCommand::StopShare,
                                    _ => MeetingCommand::SetDevice { source, on },
                                });
                            })
                            .h(px(44.))
                            .px(px(12.))
                            .items_center()
                            .justify_center()
                            .bg(rgb(0xf5f6f8))
                            .text_color(rgb(0x202127))
                            .border_1()
                            .border_color(rgb(0xe0e2e6))
                            .rounded(px(8.0))
                            .child(text(move || {
                                let s = source.get();
                                let d = state.get().device(s);
                                if s == Source::Screen
                                    && state.get().local_sharing()
                                    && !matches!(
                                        d,
                                        DeviceState::Stopping | DeviceState::StopUnconfirmed
                                    )
                                {
                                    lang::copy("正在共享 · 停止共享", "Sharing · Stop sharing").into()
                                } else {
                                    format!("{} · {}", s.label_for(lang::english()), d.label_for(lang::english()))
                                }
                            }))
                    },
                )),
        )
}

fn permissions_settings() -> impl IntoElement {
    let settings = match std::env::consts::OS {
        "macos" => Some([
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        ]),
        "windows" => Some([
            "ms-settings:privacy-webcam",
            "ms-settings:privacy-microphone",
        ]),
        _ => None,
    };
    let mut controls = view().flex_row().flex_wrap().gap_2();
    if let Some([camera, microphone]) = settings {
        for (zh, en, url) in [
            (
                "打开摄像头权限设置",
                "Open camera permission settings",
                camera,
            ),
            (
                "打开麦克风权限设置",
                "Open microphone permission settings",
                microphone,
            ),
        ] {
            let label = lang::label(zh, en);
            controls = controls.child(super::formal::outlined_action(
                label,
                || false,
                move || {
                    spawn(async move {
                        let _ = open_url(url).await;
                    });
                },
            ));
        }
    }
    controls
}

pub(super) fn screen_name() -> &'static str {
    screen_name_for(false)
}
fn screen_name_for(english: bool) -> &'static str {
    if cfg!(target_os = "macos") {
        lang::select(english, "主屏幕", "Main screen")
    } else {
        lang::select(
            english,
            "桌面区域（1280 × 720）",
            "Desktop area (1280 × 720)",
        )
    }
}

pub fn mini_bar(
    state: MeetingState,
    send: impl Fn(MeetingCommand) -> bool + Clone + 'static,
    minimized: Signal<bool>,
    entry: EntryContext,
    restore: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    let leave = send.clone();
    when(
        move || minimized.get() && entry.active_room(&state.get()),
        move || {
            let send = send.clone();
            let stop_share = send.clone();
            let leave = leave.clone();
            ui::card()
                .self_end()
                .m_3()
                .flex_row()
                .flex_wrap()
                .items_center()
                .style_when(
                    move || state.get().local_sharing(),
                    |style| style.bg(rgb(0xF5C542)).text_color(rgb(0x161513)),
                )
                .child(text(move || {
                    if state.get().local_sharing() {
                        lang::copy("会议进行中 · 正在共享", "Meeting in progress · Sharing")
                    } else {
                        lang::copy("会议进行中", "Meeting in progress")
                    }
                }))
                .child(when(
                    move || state.get().local_sharing(),
                    move || {
                        let stop_share = stop_share.clone();
                        ui::reactive_secondary(
                            "停止共享",
                            lang::label("停止共享", "Stop sharing"),
                            move || state.get().device(Source::Screen) == DeviceState::Stopping,
                            move || {
                                stop_share(MeetingCommand::StopShare);
                            },
                        )
                    },
                ))
                .child(ui::reactive_secondary(
                    "静音",
                    lang::label("静音", "Mute"),
                    move || state.get().device(Source::Mic) != DeviceState::On,
                    move || {
                        let command = MeetingCommand::SetDevice {
                            source: Source::Mic,
                            on: false,
                        };
                        send(command);
                    },
                ))
                .child(ui::reactive_secondary(
                    "返回会议",
                    lang::label("返回会议", "Back to meeting"),
                    || false,
                    move || {
                        if entry.active_room(&state.get()) {
                            minimized.set(false);
                            restore();
                        }
                    },
                ))
                .child(ui::reactive_danger(
                    lang::label("离开会议", "Leave meeting"),
                    || false,
                    move || {
                        if entry.active_room(&state.get()) {
                            leave(MeetingCommand::Leave);
                        }
                    },
                ))
        },
    )
}
