use nsh_base::input;
use nsh_core::prelude::*;
use surreal_ck_native_identity::roster::Focus;
use tokio::sync::watch;
use zeroize::Zeroizing;

use crate::{
    lang,
    roster_actor::{self, Action, HostScope, View as RosterView},
    ui,
};

pub(crate) fn panel(scope: watch::Receiver<Option<HostScope>>) -> impl IntoElement {
    let (actions, mut updates) = roster_actor::start(scope);
    let state = signal(RosterView::default());
    let invitation = signal(String::new());
    let code = signal(String::new());
    let check = signal(String::new());
    let confirm_end = signal(false);
    let cohost_room = signal(String::new());
    let stop = actions.clone();
    cleanup(move || {
        stop.close();
    });
    spawn(async move {
        loop {
            state.set(updates.borrow_and_update().clone());
            if updates.changed().await.is_err() {
                break;
            }
        }
    });
    let join = actions.clone();
    let host = actions.clone();
    let leave = actions.clone();
    let raise = actions.clone();
    let microphone = actions.clone();
    view()
        .gap_3()
        .child(ui::reactive_section_label(lang::label(
            "名册核验大会",
            "Roster-verified meeting",
        )))
        .child(when(
            move || !state.get().busy,
            move || {
                let join = join.clone();
                let host = host.clone();
                let enter_cohost = host.clone();
                ui::card()
                    .child(private_input(
                        invitation,
                        lang::label("粘贴名册邀请链接", "Paste the roster invitation link"),
                    ))
                    .child(private_input(code, lang::label("访问码", "Access code")))
                    .child(private_input(
                        check,
                        lang::label(
                            "附加核验字段（若邀请要求）",
                            "Additional verification field (if required by the invitation)",
                        ),
                    ))
                    .child(ui::reactive_action(
                        lang::label("核验并加入", "Verify and join"),
                        move || invitation.get().is_empty() || code.get().is_empty(),
                        move || {
                            let action = Action::Join(
                                Zeroizing::new(invitation.get()),
                                Zeroizing::new(code.get()),
                                Zeroizing::new(check.get()),
                            );
                            if join.try_send(action).is_ok() {
                                invitation.set(String::new());
                                code.set(String::new());
                                check.set(String::new());
                            }
                        },
                    ))
                    .child(when(
                        move || state.get().member_available,
                        move || {
                            let enter = enter_cohost.clone();
                            view()
                                .child(
                                    input()
                                        .value(move || cohost_room.get())
                                        .placeholder(lang::label(
                                            "协办大会编号",
                                            "Co-host meeting code",
                                        ))
                                        .on_change(move |value: &str| {
                                            cohost_room.set(value.to_owned())
                                        }),
                                )
                                .child(ui::reactive_secondary(
                                    "进入协办席位",
                                    lang::label("进入协办席位", "Enter co-host seat"),
                                    move || cohost_room.get().trim().is_empty(),
                                    move || {
                                        let _ = enter.try_send(Action::Cohost(
                                            cohost_room.get().trim().to_owned(),
                                        ));
                                    },
                                ))
                        },
                    ))
                    .child(when(
                        move || state.get().host_available,
                        move || {
                            let host = host.clone();
                            ui::reactive_secondary(
                                "主持名册大会",
                                lang::label("主持名册大会", "Host roster meeting"),
                                || false,
                                move || {
                                    let _ = host.try_send(Action::Host);
                                },
                            )
                        },
                    ))
            },
        ))
        .child(when(
            move || !state.get().message.is_empty(),
            move || ui::note(move || display_message(lang::english(), &state.get().message)),
        ))
        .child(when(
            move || state.get().busy,
            move || {
                let leave = leave.clone();
                ui::reactive_secondary(
                    "离开名册会议",
                    lang::label("离开名册会议", "Leave roster meeting"),
                    || false,
                    move || {
                        confirm_end.set(false);
                        let _ = leave.try_send(Action::Leave);
                    },
                )
            },
        ))
        .child(when(
            move || state.get().connected,
            move || {
                view()
                    .gap_2()
                    .child(text(move || state.get().title))
                    .child(when(
                        move || state.get().video.is_some(),
                        move || {
                            native(surreal_ck_native_video_view::COMPONENT_NAME)
                                .prop("streamId", move || {
                                    serde_json::Value::String(state.get().video.unwrap_or_default())
                                })
                                .w(px(320.0))
                                .h(px(180.0))
                        },
                    ))
            },
        ))
        .child(when(
            move || {
                let s = state.get();
                s.connected && s.host.is_none() && !s.cohost
            },
            move || {
                let raise = raise.clone();
                let start_mic = microphone.clone();
                let stop_mic = microphone.clone();
                view()
                    .gap_2()
                    .child(ui::reactive_secondary(
                        "举手申请发言",
                        lang::label("举手申请发言", "Raise hand to speak"),
                        move || state.get().may_speak,
                        move || {
                            let _ = raise.try_send(Action::Raise);
                        },
                    ))
                    .child(when(
                        move || state.get().may_speak && !state.get().microphone,
                        move || {
                            let start_mic = start_mic.clone();
                            ui::reactive_action(
                                lang::label(
                                    "已获准发言 · 开启麦克风",
                                    "Permission granted · Turn on microphone",
                                ),
                                || false,
                                move || {
                                    let _ = start_mic.try_send(Action::Microphone(true));
                                },
                            )
                        },
                    ))
                    .child(when(
                        move || state.get().microphone,
                        move || {
                            let stop_mic = stop_mic.clone();
                            ui::reactive_secondary(
                                "关闭麦克风",
                                lang::label("关闭麦克风", "Turn off microphone"),
                                || false,
                                move || {
                                    let _ = stop_mic.try_send(Action::Microphone(false));
                                },
                            )
                        },
                    ))
            },
        ))
        .child(when(
            move || cfg!(target_os = "linux") && state.get().cohost,
            {
                let actions = actions.clone();
                move || share_controls(actions.clone(), move || state.get().sharing)
            },
        ))
        .child(host_panel(state, actions, confirm_end))
}

#[cfg(target_os = "linux")]
fn share_controls(
    actions: async_channel::Sender<Action>,
    sharing: impl Fn() -> bool + Copy + 'static,
) -> impl IntoElement {
    view()
        .child(ui::reactive_secondary(
            "共享整个屏幕",
            lang::label("共享整个屏幕", "Share entire screen"),
            sharing,
            {
                let start = actions.clone();
                move || {
                    let _ = start.try_send(Action::Share(true));
                }
            },
        ))
        .child(ui::reactive_secondary(
            "停止屏幕共享",
            lang::label("停止屏幕共享", "Stop screen sharing"),
            move || !sharing(),
            move || {
                let _ = actions.try_send(Action::Share(false));
            },
        ))
}

#[cfg(target_os = "android")]
fn share_controls(
    _actions: async_channel::Sender<Action>,
    _sharing: impl Fn() -> bool + Copy + 'static,
) -> impl IntoElement {
    view()
}

fn private_input(
    value: Signal<String>,
    placeholder: impl Fn() -> &'static str + 'static,
) -> impl IntoElement {
    input()
        .masked(true)
        .value(move || value.get())
        .on_change(move |text: &str| value.set(text.to_owned()))
        .placeholder(placeholder)
}

fn host_panel(
    state: Signal<RosterView>,
    actions: async_channel::Sender<Action>,
    confirm_end: Signal<bool>,
) -> impl IntoElement {
    let open = actions.clone();
    let cohost_subject = signal(String::new());
    view()
        .gap_2()
        .child(each(
            move || state.get().host.map(|h| h.meetings).unwrap_or_default(),
            |meeting| meeting.0.clone(),
            move |meeting, _| {
                let open = open.clone();
                view()
                    .gap_2()
                    .child(text(move || meeting.get().2))
                    .child(ui::reactive_action(
                        lang::label("进入主持席位", "Enter host seat"),
                        move || !state.get().title.is_empty(),
                        move || {
                            let (id, room, title) = meeting.get();
                            let _ = open.try_send(Action::Open(id, room, title));
                        },
                    ))
            },
        ))
        .child(when(
            move || state.get().connected && state.get().host.is_some(),
            move || {
                let lock = actions.clone();
                let auto = actions.clone();
                let speaker = actions.clone();
                let screen = actions.clone();
                let mute = actions.clone();
                let share = actions.clone();
                let designate = actions.clone();
                let end = actions.clone();
                let attendee_action = actions.clone();
                ui::card()
                    .child(ui::note(move || {
                        if state.get().host.is_some_and(|h| h.locked) {
                            lang::copy("会场已锁定", "Meeting locked")
                        } else {
                            lang::copy("会场开放", "Meeting open")
                        }
                        .into()
                    }))
                    .child(ui::reactive_secondary(
                        "锁定／解除锁定会议",
                        lang::label("锁定／解除锁定会议", "Lock / unlock meeting"),
                        || false,
                        move || {
                            if let Some(host) = state.get().host {
                                let _ = lock.try_send(Action::Lock(!host.locked));
                            }
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "焦点：自动",
                        lang::label("焦点：自动", "Focus: Automatic"),
                        move || state.get().focus == Focus::Auto,
                        move || {
                            let _ = auto.try_send(Action::Focus(Focus::Auto));
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "焦点：主讲画面",
                        lang::label("焦点：主讲画面", "Focus: Speaker"),
                        move || state.get().focus == Focus::Speaker,
                        move || {
                            let _ = speaker.try_send(Action::Focus(Focus::Speaker));
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "焦点：共享画面",
                        lang::label("焦点：共享画面", "Focus: Shared screen"),
                        move || state.get().focus == Focus::Screen,
                        move || {
                            let _ = screen.try_send(Action::Focus(Focus::Screen));
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "一键全员静音",
                        lang::label("一键全员静音", "Mute everyone"),
                        || false,
                        move || {
                            let _ = mute.try_send(Action::MuteAll);
                        },
                    ))
                    .child(when(
                        || cfg!(target_os = "linux"),
                        move || {
                            share_controls(share.clone(), move || {
                                state.get().host.is_some_and(|h| h.sharing)
                            })
                        },
                    ))
                    .child(ui::note(move || {
                        state
                            .get()
                            .host
                            .map(|h| {
                                if lang::english() {
                                    format!("Co-host meeting code: {}", h.room)
                                } else {
                                    format!("协办大会编号：{}", h.room)
                                }
                            })
                            .unwrap_or_default()
                    }))
                    .child(
                        input()
                            .value(move || cohost_subject.get())
                            .placeholder(lang::label(
                                "工作区成员的 OIDC 主体 ID",
                                "Workspace member OIDC subject ID",
                            ))
                            .on_change(move |value: &str| cohost_subject.set(value.to_owned())),
                    )
                    .child(ui::reactive_secondary(
                        "指定协办人（仅共享屏幕）",
                        lang::label(
                            "指定协办人（仅共享屏幕）",
                            "Designate co-host (screen sharing only)",
                        ),
                        move || cohost_subject.get().trim().is_empty(),
                        move || {
                            let _ = designate.try_send(Action::Designate(
                                cohost_subject.get().trim().to_owned(),
                            ));
                        },
                    ))
                    .child(ui::reactive_section_label(lang::label(
                        "举手队列与参会人",
                        "Raised hands and participants",
                    )))
                    .child(each(
                        move || state.get().host.map(|h| h.participants).unwrap_or_default(),
                        |p| p.id.clone(),
                        move |attendee, _| {
                            let grant = attendee_action.clone();
                            let revoke = attendee_action.clone();
                            let muting = attendee_action.clone();
                            let verify_revoke = signal(false);
                            ui::card()
                                .child(text(move || {
                                    let p = attendee.get();
                                    match p.raised_at {
                                        Some(ms) => {
                                            if lang::english() {
                                                format!(
                                                    "{} · Hand raised at: {}",
                                                    p.name,
                                                    std::time::UNIX_EPOCH
                                                        .checked_add(
                                                            std::time::Duration::from_millis(ms)
                                                        )
                                                        .map(crate::local_time::confirmed_label)
                                                        .unwrap_or_else(|| lang::copy(
                                                            "时间未确认",
                                                            "Time not confirmed"
                                                        )
                                                        .into())
                                                )
                                            } else {
                                                format!(
                                                    "{} · 举手时间：{}",
                                                    p.name,
                                                    std::time::UNIX_EPOCH
                                                        .checked_add(
                                                            std::time::Duration::from_millis(ms)
                                                        )
                                                        .map(crate::local_time::confirmed_label)
                                                        .unwrap_or_else(|| lang::copy(
                                                            "时间未确认",
                                                            "Time not confirmed"
                                                        )
                                                        .into())
                                                )
                                            }
                                        }
                                        None if p.speaking => {
                                            if lang::english() {
                                                format!("{} · May speak", p.name)
                                            } else {
                                                format!("{} · 可发言", p.name)
                                            }
                                        }
                                        _ => p.name,
                                    }
                                }))
                                .child(ui::reactive_secondary(
                                    "允许发言",
                                    lang::label("允许发言", "Allow speaking"),
                                    move || attendee.get().speaking,
                                    move || {
                                        let _ =
                                            grant.try_send(Action::Speak(attendee.get().id, true));
                                    },
                                ))
                                .child(ui::reactive_secondary(
                                    "收回发言权",
                                    lang::label("收回发言权", "Revoke speaking permission"),
                                    move || !attendee.get().speaking,
                                    move || {
                                        let _ = muting
                                            .try_send(Action::Speak(attendee.get().id, false));
                                    },
                                ))
                                .child(ui::reactive_secondary(
                                    "移出并吊销资格",
                                    lang::label("移出并吊销资格", "Remove and revoke access"),
                                    move || verify_revoke.get(),
                                    move || verify_revoke.set(true),
                                ))
                                .child(when(
                                    move || verify_revoke.get(),
                                    move || {
                                        let revoke = revoke.clone();
                                        view()
                                            .child(ui::reactive_action(
                                                lang::label("确认吊销", "Confirm revocation"),
                                                || false,
                                                move || {
                                                    verify_revoke.set(false);
                                                    let _ = revoke.try_send(Action::Revoke(
                                                        attendee.get().id,
                                                    ));
                                                },
                                            ))
                                            .child(ui::reactive_secondary(
                                                "取消",
                                                lang::label("取消", "Cancel"),
                                                || false,
                                                move || verify_revoke.set(false),
                                            ))
                                    },
                                ))
                        },
                    ))
                    .child(ui::reactive_secondary(
                        "结束全体会议",
                        lang::label("结束全体会议", "End meeting for everyone"),
                        move || confirm_end.get(),
                        move || confirm_end.set(true),
                    ))
                    .child(when(
                        move || confirm_end.get(),
                        move || {
                            let end = end.clone();
                            view()
                                .child(ui::reactive_action(
                                    lang::label(
                                        "确认结束全体会议",
                                        "Confirm ending the meeting for everyone",
                                    ),
                                    || false,
                                    move || {
                                        confirm_end.set(false);
                                        let _ = end.try_send(Action::End);
                                    },
                                ))
                                .child(ui::reactive_secondary(
                                    "取消",
                                    lang::label("取消", "Cancel"),
                                    || false,
                                    move || confirm_end.set(false),
                                ))
                        },
                    ))
            },
        ))
}

fn display_message(english: bool, value: &str) -> String {
    if !english {
        return value.to_owned();
    }
    match value {
        "无法启动原生名册会议" => "Unable to start the native roster meeting.".to_owned(),
        "正在核验名册" => "Verifying roster…".to_owned(),
        "正在读取名册会议" => "Reading roster meetings…".to_owned(),
        "正在连接协办席位" => "Connecting to co-host seat…".to_owned(),
        "选择要主持的正式会议" => "Select the meeting to host.".to_owned(),
        "正在连接主持席位" => "Connecting to host seat…".to_owned(),
        "已进入主持席位" => "Host seat entered.".to_owned(),
        "已结束全体会议" => "The meeting ended for everyone.".to_owned(),
        "已授权协办人共享屏幕" => {
            "The co-host has been authorized to share their screen.".to_owned()
        }
        "已进入协办席位 · 仅可共享屏幕" => {
            "Co-host seat entered · Screen sharing only".to_owned()
        }
        "主持人已结束会议" => "The host ended the meeting.".to_owned(),
        "此席位已在另一台设备核验" => {
            "This seat has been verified on another device.".to_owned()
        }
        "主持人已移出此席位" => "The host removed this seat.".to_owned(),
        "本场参会资格已失效" => {
            "Your access to this meeting is no longer valid.".to_owned()
        }
        "等待主持人准入" => "Waiting for the host to admit you.".to_owned(),
        "等待主持人开启媒体" => "Waiting for the host to enable media.".to_owned(),
        "会议已锁定，暂不接受新入场" => {
            "The meeting is locked and is not accepting new participants.".to_owned()
        }
        "正在加入私有 SFU" => "Joining private media server…".to_owned(),
        "已加入 · 默认只听" => "Joined · Listen only by default".to_owned(),
        "会议连接已关闭" => "The meeting connection closed.".to_owned(),
        "已离开会议" => "Left the meeting.".to_owned(),
        "请授权麦克风，并再次点击开启" => {
            "Allow microphone access, then click to turn it on again.".to_owned()
        }
        "已提交举手申请" => "Request to speak submitted.".to_owned(),
        "无法捕获屏幕，请检查显示环境与系统授权" => {
            "Unable to capture the screen. Check the display environment and system permission."
                .to_owned()
        }
        "屏幕共享发布失败" => "Unable to publish screen sharing.".to_owned(),
        _ => crate::ui::meeting::display_actor_message(english, value),
    }
}
