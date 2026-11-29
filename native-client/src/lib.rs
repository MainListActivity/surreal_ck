//! Surreal 协作客户端：NSH 原生界面，无 WebView。
#[cfg(all(target_os = "android", feature = "android-native-media"))]
mod android_call_bridge;
#[cfg(all(target_os = "android", feature = "android-auto-update"))]
pub mod android_documents;
#[cfg(all(target_os = "android", feature = "android-native-oauth"))]
pub mod android_oauth;
#[cfg(all(target_os = "android", feature = "experimental-native-roster-sfu"))]
pub mod android_roster_sfu;
mod bridge;
mod call_bridge;
mod call_ui;
#[cfg(feature = "experimental-enterprise-files")]
mod enterprise_file_tools;
#[cfg(feature = "experimental-enterprise-files")]
mod enterprise_files;
#[cfg(feature = "experimental-enterprise-signaling")]
pub mod enterprise_peer;
#[cfg(feature = "experimental-enterprise-media")]
mod enterprise_tools;
mod file_dialogs;
mod file_ui;
mod first_screen;
#[cfg(all(test, not(manual_update_preview)))]
mod gate_ui_tests;
#[cfg(manual_update_preview)]
mod github_update_ui;
mod identity_ui;
#[cfg(feature = "experimental-enterprise-meeting")]
mod meeting_actor;
pub mod model;
mod network_config;
mod network_ui;
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    feature = "experimental-native-roster-sfu"
))]
mod roster_actor;
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    feature = "experimental-native-roster-sfu"
))]
mod roster_media;
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    feature = "experimental-native-roster-sfu"
))]
mod roster_ui;
#[cfg_attr(manual_update_preview, allow(dead_code))]
mod startup;
mod ui;
#[cfg_attr(manual_update_preview, allow(dead_code))]
mod update_gate;
mod verification_ui;
use bridge::{Command, Update};
use nsh_base::theme;
use nsh_core::prelude::*;
#[native_module("surreal-collaboration/native")]
fn native(registry: &mut Registry) {
    registry.register::<App>();
    registry.assets(assets!());
}
#[cfg(target_os = "linux")]
#[nsh_core::element::native_components(linux)]
fn video_components(components: &surreal_ck_native_video_view::linux::Components) {
    surreal_ck_native_video_view::linux::register(components);
}
// 实验目标宿主必须与Cargo feature、手写入口注册及renderer门闩同时启用。
#[cfg(all(target_os = "macos", feature = "experimental-macos-video"))]
#[nsh_core::element::native_components(macos)]
fn video_components(components: &surreal_ck_native_video_view::macos::Components) {
    surreal_ck_native_video_view::macos::register(components);
}
#[cfg(all(target_os = "windows", feature = "experimental-windows-video"))]
#[nsh_core::element::native_components(windows)]
fn video_components(components: &surreal_ck_native_video_view::windows::Components) {
    surreal_ck_native_video_view::windows::register(components);
}
#[cfg(manual_update_preview)]
fn update_panel() -> impl IntoElement {
    github_update_ui::github_update_panel()
}
#[cfg(not(manual_update_preview))]
fn update_panel() -> impl IntoElement {
    view()
}
#[component]
pub fn Collaboration() -> impl IntoElement {
    use call_bridge::Source;
    use first_screen::{ConversationFilter, Delivery, Page, Session};
    use nsh_base::button;
    use ui::icons::Icon;
    apply_theme();
    let page = signal(Page::Messages);
    let account_open = signal(false);
    let directory_search = signal(String::new());
    let guest_mode = signal(false);
    let media_open = signal(false);
    let draft = signal(String::new());
    let remote = signal(String::new());
    let local = signal(String::new());
    let connected = signal(false);
    let busy = signal(false);
    let sending = signal(false);
    let status = signal("离线".to_owned());
    let session = signal(Session::Offline);
    let identity = signal(first_screen::IdentitySummary::default());
    let login_required = identity_ui::identity_available();
    let onboarding =
        move || login_required && identity.get().workspace.is_none() && !guest_mode.get();
    let team_messages = move || {
        cfg!(feature = "experimental-enterprise-signaling")
            && identity.get().workspace.is_some()
            && !connected.get()
    };
    let quick_jump = signal(false);
    on_key("mod+k", move |_| {
        if !onboarding() {
            quick_jump.set(!quick_jump.get_untracked());
        }
    });
    on_key("escape", move |_| {
        account_open.set(false);
        media_open.set(false);
        quick_jump.set(false);
    });
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_bridge = meeting_actor::Bridge::new();
    #[cfg(feature = "experimental-enterprise-meeting")]
    let minimized = signal(false);
    #[cfg(feature = "experimental-enterprise-meeting")]
    let prejoin = signal(None::<ui::meeting::MeetingCommand>);
    let messages = signal(Vec::<first_screen::Message>::new());
    let query = signal(String::new());
    let filter = signal(ConversationFilter::All);
    let (commands, updates, verification_gate) = bridge::start();
    let verification = verification_ui::VerificationUi::new(verification_gate, connected, busy);
    let verification_commands = commands.clone();
    let network = network_ui::NetworkUi::new();
    let network_commands = commands.clone();
    let files = file_ui::Files::new();
    let call = call_ui::CallUi::new();
    let call_commands = commands.clone();
    cleanup(move || files.cleanup());
    let file_commands = commands.clone();
    let cleanup_commands = commands.clone();
    cleanup(move || {
        cleanup_commands.close();
    });
    spawn(async move {
        while let Ok(update) = updates.recv().await {
            verification.sync();
            match update {
                Update::Verification(notice) => verification.event(notice),
                Update::Media(event) => call.event(event),
                Update::FileOffered(id) => files.offered(id),
                Update::FileAcceptResult(id, result) => files.accept_result(id, result),
                Update::File(event) => files.event(event),
                Update::Code(code) => {
                    local.set(code);
                    busy.set(false);
                    status.set("连接码已生成，请复制给对方。".into());
                }
                Update::DirectFailed => network.direct_failed(),
                Update::Connected(mode) => {
                    connected.set(true);
                    busy.set(false);
                    session.set(Session::Connected);
                    status.set(mode.label().into());
                }
                Update::Text(text) => messages.update(|m| first_screen::received(m, text)),
                Update::Queued(text) => {
                    sending.set(false);
                    if draft.get_untracked() == text {
                        draft.set(String::new());
                    }
                    messages.update(|m| first_screen::queued(m, &text));
                }
                Update::Status(s) => {
                    if s == "failed" || s == "disconnected" || s == "closed" {
                        connected.set(false);
                        busy.set(false);
                        session.set(if s == "failed" {
                            Session::Failed(format!("连接状态 {s}"))
                        } else {
                            Session::Offline
                        });
                    }
                    status.set(format!("连接状态：{s}"));
                }
                Update::Error(s) => {
                    files.failed();
                    sending.set(false);
                    busy.set(false);
                    messages.update(|m| first_screen::failed(m));
                    if !connected.get_untracked() {
                        session.set(Session::Failed(s.clone()));
                    }
                    status.set(format!("失败：{s}"));
                }
                Update::Closed => {
                    files.disconnected();
                    call.disconnected();
                    sending.set(false);
                    busy.set(false);
                    connected.set(false);
                    messages.update(|m| first_screen::failed(m));
                    session.set(Session::Offline);
                    status.set("离线".into());
                }
            }
        }
    });
    let offer = commands.clone();
    let answer = commands.clone();
    let accept = commands.clone();
    let send = commands.clone();
    let emergency_close = commands.clone();
    let close = commands.clone();
    let send_message = std::rc::Rc::new(move || {
        let text = draft.get_untracked();
        if !connected.get_untracked() || sending.get_untracked() || text.trim().is_empty() {
            return;
        }
        sending.set(true);
        messages.update(|m| first_screen::pending(m, text.clone()));
        if send.try_send(Command::Send(text)).is_err() {
            sending.set(false);
            messages.update(|m| first_screen::failed(m));
            status.set("发送队列已满，请重试".into());
        }
    });
    let submit_message = send_message.clone();
    let wide = || window().width >= px(960.0);
    // 有连接、正在关闭或媒体尚未确认关闭时，才在顶部显示状态条和停止按钮。
    let session_alert = move || session.get().failed();
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_attention = {
        let state = meeting_bridge.state();
        move || {
            state
                .get()
                .devices
                .values()
                .any(|device| *device != ui::meeting::DeviceState::Off)
        }
    };
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_attention = || false;
    let stop_media = move || {
        ui::danger(
            "停止全部媒体",
            move || !call.needs_stop(),
            move || {
                verification.cancel();
                if emergency_close.try_send(Command::Close).is_ok() {
                    network.reset();
                    connected.set(false);
                    busy.set(true);
                    session.set(Session::Offline);
                    status.set("正在关闭连接和媒体，等待设备确认…".into());
                } else {
                    status.set("关闭请求尚未送达，请重试；设备状态未改变。".into());
                }
            },
        )
    };
    let conversation_list = move || {
        let visible = move || {
            first_screen::visible_conversations(connected.get(), &query.get(), filter.get())
        };
        let empty = move || {
            first_screen::conversation_empty(
                &identity.get(),
                connected.get(),
                filter.get(),
                &query.get(),
            )
        };
        view()
            .gap_3()
            .child(
                view()
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .child(
                        text("消息")
                            .text_size(px(22.0))
                            .font_weight(FontWeight::BOLD)
                            .test_id("conversation-heading"),
                    )
                    .child(view().flex_1()),
            )
            .child(ui::search_field(query, first_screen::SEARCH_PLACEHOLDER))
            .child(
                ui::segment_track()
                    .child(ui::segment(
                        ConversationFilter::All.label(),
                        move || filter.get() == ConversationFilter::All,
                        move || filter.set(ConversationFilter::All),
                    ))
                    .child(ui::segment(
                        ConversationFilter::Unread.label(),
                        move || filter.get() == ConversationFilter::Unread,
                        move || filter.set(ConversationFilter::Unread),
                    ))
                    .child(ui::segment(
                        ConversationFilter::Group.label(),
                        move || filter.get() == ConversationFilter::Group,
                        move || filter.set(ConversationFilter::Group),
                    )),
            )
            .child(when(
                move || visible().is_empty(),
                move || {
                    ui::empty_state(
                        Icon::Chat,
                        move || empty().0.to_owned(),
                        move || empty().1.to_owned(),
                    )
                    .child(when(
                        move || identity.get().can_sign_in(),
                        move || {
                            ui::action("登录企业账号", || false, move || account_open.set(true))
                        },
                    ))
                },
            ))
            .child(when(
                move || !visible().is_empty(),
                move || {
                    view()
                        .flex_row()
                        .items_center()
                        .gap_3()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(rgba(ui::GOLD_TINT).to_hsla())
                        .child(ui::avatar(|| "直".to_owned(), 40.0))
                        .child(
                            view()
                                .flex_1()
                                .gap_1()
                                .child(
                                    text(move || {
                                        visible()
                                            .first()
                                            .map(|conversation| conversation.title.clone())
                                            .unwrap_or_default()
                                    })
                                    .text_size(px(15.0))
                                    .font_weight(FontWeight::SEMIBOLD),
                                )
                                .child(ui::note(move || session.get().line())),
                        )
                },
            ))
    };
    // 消息页：会话头、气泡记录、底部输入。没有会话时显示空状态，不编造联系人。
    let messages_page = view()
        .flex_1()
        .style_when(
            move || page.get() != Page::Messages || team_messages(),
            |style| style.hidden(),
        )
        .child(when(
            move || !wide(),
            move || view().px_4().pt(px(12.0)).child(conversation_list()),
        ))
        .child(when(
            move || connected.get(),
            move || {
                view()
                    .flex_row()
                    .items_center()
                    .gap_3()
                    .px_5()
                    .py_3()
                    .border_b_1()
                    .border_color(move || theme().border)
                    .child(ui::avatar(|| "直".to_owned(), 36.0))
                    .child(
                        view()
                            .flex_1()
                            .gap_1()
                            .child(
                                text(move || first_screen::direct_conversation().title)
                                    .text_size(px(17.0))
                                    .font_weight(FontWeight::BOLD),
                            )
                            .child(ui::note(move || session.get().line())),
                    )
            },
        ))
        .child(when(
            move || !connected.get() && messages.get().is_empty(),
            move || {
                ui::empty_state(
                    Icon::Chat,
                    || first_screen::NO_CONVERSATION.to_owned(),
                    || first_screen::NO_CONVERSATION_HINT.to_owned(),
                )
                .flex_1()
                .child(
                    text(move || session.get().line())
                        .test_id("session-state")
                        .text_size(px(12.0))
                        .text_color(move || theme().muted_foreground),
                )
            },
        ))
        .child(when(
            move || connected.get() && messages.get().is_empty(),
            || {
                view()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .child(ui::note(|| first_screen::EMPTY_MESSAGES.to_owned()))
            },
        ))
        .child(
            scroll()
                .max_h(px(220.0))
                .style_when(
                    move || !connected.get() && !files.can_export(),
                    |style| style.hidden(),
                )
                .child(files.panel(file_commands, connected)),
        )
        .child(
            virtual_list(
                move || messages.get().len(),
                move |at| {
                    let index = at.index();
                    let mine = move || {
                        messages
                            .get()
                            .get(index)
                            .map(|message| message.mine)
                            .unwrap_or(false)
                    };
                    let failed = move || {
                        messages
                            .get()
                            .get(index)
                            .is_some_and(|message| message.delivery == Delivery::Failed)
                    };
                    let grouped = move || {
                        let list = messages.get();
                        index > 0
                            && list
                                .get(index)
                                .is_some_and(|message| message.continues(&list[index - 1]))
                    };
                    view()
                        .flex_row()
                        .px_5()
                        .py_1()
                        .style_when(mine, |style| style.justify_end())
                        .child(
                            view()
                                .max_w(px(520.0))
                                .gap_1()
                                .style_when(mine, |style| style.items_end())
                                .child(
                                    text(move || {
                                        messages.get().get(index).map_or_else(
                                            String::new,
                                            |message| {
                                                format!(
                                                    "{} · {}",
                                                    if message.mine { "我" } else { "对方" },
                                                    message.time_label()
                                                )
                                            },
                                        )
                                    })
                                    .text_size(px(12.0))
                                    .text_color(move || theme().muted_foreground)
                                    .style_when(grouped, |style| style.hidden()),
                                )
                                .child(
                                    view()
                                        .label(move || {
                                            messages
                                                .get()
                                                .get(index)
                                                .map(|message| message.label())
                                                .unwrap_or_default()
                                        })
                                        .px_3()
                                        .py_2()
                                        .rounded(px(12.0))
                                        .border_1()
                                        .border_color(move || {
                                            if failed() {
                                                theme().destructive
                                            } else {
                                                bubble_border(mine())
                                            }
                                        })
                                        .style_when(failed, |style| style.border_dashed())
                                        .bg(move || bubble_fill(mine()))
                                        .child(
                                            text(move || {
                                                messages
                                                    .get()
                                                    .get(index)
                                                    .map(|message| message.text.clone())
                                                    .unwrap_or_default()
                                            })
                                            .text_size(px(15.0)),
                                        ),
                                )
                                .child(
                                    text(move || {
                                        messages
                                            .get()
                                            .get(index)
                                            .and_then(|message| message.status().map(str::to_owned))
                                            .unwrap_or_default()
                                    })
                                    .text_size(px(12.0))
                                    .text_color(move || status_color(failed()))
                                    .style_when(move || !mine(), |style| style.hidden()),
                                ),
                        )
                },
            )
            .estimated_item_size(px(64.0))
            .style_when(move || messages.get().is_empty(), |style| style.hidden())
            .flex_1(),
        )
        .child(
            view().px_5().pt(px(8.0)).pb(px(16.0)).child(
                view()
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .pl(px(10.0))
                    .pr(px(6.0))
                    .py_1()
                    .border_1()
                    .border_color(move || theme().input)
                    .rounded(px(12.0))
                    .bg(move || theme().card)
                    .child(ui::composer(
                        draft,
                        first_screen::COMPOSER_PLACEHOLDER,
                        move || submit_message(),
                    ))
                    .child(ui::send_control(
                        first_screen::SEND_LABEL,
                        move || !connected.get() || sending.get() || draft.get().trim().is_empty(),
                        move || send_message(),
                    )),
            ),
        );
    // 会议首页：企业会议构建接入真实 actor；其余构建保持禁用入口与说明，不显示假舞台。
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_page = view()
        .gap_4()
        .style_when(move || page.get() != Page::Meeting, |style| style.hidden())
        .child(ui::meeting::meeting_page_in_shell(
            meeting_bridge.state(),
            meeting_bridge.sender(),
            meeting_bridge.video(),
            minimized,
            prejoin,
            move || page.set(Page::Messages),
        ));
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_mini_bar = ui::meeting::mini_bar(
        meeting_bridge.state(),
        meeting_bridge.sender(),
        minimized,
        move || page.set(Page::Meeting),
    );
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_mini_bar = view();
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_page = view()
        .gap_4()
        .style_when(move || page.get() != Page::Meeting, |style| style.hidden())
        .child(ui::page_header("会议", || {
            "从会话里一键发起，或用会议号加入。".to_owned()
        }))
        .child(
            view()
                .flex_row()
                .flex_wrap()
                .gap_3()
                .child(
                    ui::entry_card(Icon::Video, true, first_screen::MEETING_START, || {
                        "先检查麦克风和摄像头，再邀请会话成员。".to_owned()
                    })
                    .child(ui::action("开始", || true, || {})),
                )
                .child(
                    ui::entry_card(Icon::Link, false, first_screen::MEETING_JOIN, || {
                        "输入同事发来的会议号。".to_owned()
                    })
                    .child(ui::secondary("加入", || true, || {})),
                ),
        )
        .child(ui::note(move || {
            first_screen::meeting_unavailable(&identity.get()).to_owned()
        }))
        .child(ui::section_label("进行中"))
        .child(ui::card().child(ui::empty_state(
            Icon::Video,
            || first_screen::NO_LIVE_MEETINGS.to_owned(),
            || first_screen::NO_LIVE_MEETINGS_HINT.to_owned(),
        )));
    // 设置：关于、更新与开发者诊断入口；诊断降到最后，不与普通设置同等显眼。
    let settings_page = view()
        .gap_4()
        .style_when(move || page.get() != Page::Settings, |style| style.hidden())
        .child(ui::page_header("设置", || {
            first_screen::PURPOSE.to_owned()
        }))
        .child(ui::section_label("账号与工作区"))
        .child(ui::card().child(ui::secondary(
            "管理账号与工作区",
            || false,
            move || account_open.set(true),
        )))
        .child(ui::section_label("关于与更新"))
        .child(
            ui::card()
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .gap_3()
                        .child(ui::brand_mark(44.0))
                        .child(
                            view()
                                .flex_1()
                                .gap_1()
                                .child(
                                    text("吉吉 · 团队协同")
                                        .text_size(px(15.0))
                                        .font_weight(FontWeight::SEMIBOLD),
                                )
                                .child(
                                    text(concat!("当前版本：", env!("CARGO_PKG_VERSION")))
                                        .text_size(px(13.0))
                                        .text_color(move || theme().muted_foreground),
                                ),
                        ),
                )
                .child(when(first_screen::is_preview, || {
                    ui::warning_card(first_screen::PREVIEW_LABEL)
                })),
        )
        .child(when(first_screen::is_preview, || {
            ui::card().child(update_panel())
        }))
        .child(ui::section_label("高级"))
        .child(
            ui::card().child(
                ui::card_row(
                    || first_screen::DIAGNOSTICS_TITLE.to_owned(),
                    || first_screen::DIAGNOSTICS_NOTICE.to_owned(),
                )
                .child(ui::secondary(
                    "打开开发者诊断",
                    || false,
                    move || page.set(Page::Diagnostics),
                )),
            ),
        );
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    let (roster_host, host_scope) = tokio::sync::watch::channel(None);
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    let meeting_page = meeting_page.child(roster_ui::panel(host_scope));
    let identity_ui::IdentityPanels {
        account,
        directory,
        chat,
        diagnostics,
    } = identity_ui::enterprise_identity(
        identity,
        page,
        directory_search,
        #[cfg(feature = "experimental-enterprise-meeting")]
        &meeting_bridge,
        #[cfg(feature = "experimental-enterprise-meeting")]
        prejoin,
        #[cfg(all(
            any(target_os = "linux", target_os = "android"),
            feature = "experimental-native-roster-sfu"
        ))]
        roster_host,
    );
    let members_page = view()
        .gap_4()
        .style_when(move || page.get() != Page::Members, |style| style.hidden())
        .child(ui::page_header("通讯录", move || {
            identity.get().workspace_line()
        }))
        .child(ui::card().child(ui::empty_state(
            Icon::People,
            move || first_screen::members_empty(&identity.get()).0.to_owned(),
            move || first_screen::members_empty(&identity.get()).1,
        )))
        .child(directory);
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_diagnostics =
        {
            let meeting = meeting_bridge.state();
            view()
                .style_when(move || meeting.get().room.is_none(), |style| style.hidden())
                .child(text("会议选路"))
                .child(text(move || {
                    let current = meeting.get();
                    let mut lines = Vec::new();
                    if current.managed_ice_unavailable {
                        lines.push("托管 ICE 配置不可用；新连接仅尝试直连。".to_owned());
                    }
                    if let Some(room) = current.room {
                        lines.extend(room.members.iter().filter(|member| !member.is_local).map(
                            |member| format!("{}：{}", member.display_name, member.edge.label()),
                        ));
                    }
                    lines.join("\n")
                }))
        };
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_diagnostics = view();
    // 开发者诊断：手动 P2P、STUN/TURN、连接指纹、媒体与文件调试。安全能力保留，只是不在首屏。
    let diagnostics_page = view()
        .gap_3()
        .style_when(
            move || page.get() != Page::Diagnostics,
            |style| style.hidden(),
        )
        .child(
            text("开发者诊断 · 手动直连")
                .text_size(px(22.0))
                .font_weight(FontWeight::BOLD),
        )
        .child(ui::note(|| first_screen::DIAGNOSTICS_NOTICE.to_owned()))
        .child(meeting_diagnostics)
        .child(text(move || status.get()).text_color(move || theme().muted_foreground))
        .child(verification.panel(verification_commands, busy))
        .child(
            view()
                .flex_row()
                .gap_2()
                .child(ui::action(
                    "创建邀请",
                    move || busy.get(),
                    move || {
                        let settings = match network.direct_settings() {
                            Ok(s) => s,
                            Err(e) => {
                                status.set(e);
                                return;
                            }
                        };
                        verification.cancel();
                        network.reset();
                        busy.set(true);
                        connected.set(false);
                        session.set(Session::Connecting);
                        local.set(String::new());
                        status.set("正在生成邀请…".into());
                        if offer.try_send(Command::Offer(settings)).is_err() {
                            busy.set(false);
                            session.set(Session::Failed("操作繁忙".into()));
                            status.set("操作繁忙，请重试".into());
                        }
                    },
                ))
                .child(ui::action(
                    "复制连接码",
                    move || local.get().is_empty(),
                    move || set_clipboard(local.get_untracked()),
                ))
                .child(ui::action(
                    "断开",
                    move || false,
                    move || {
                        verification.cancel();
                        network.reset();
                        connected.set(false);
                        session.set(Session::Offline);
                        let _ = close.try_send(Command::Close);
                        local.set(String::new());
                    },
                )),
        )
        .child(ui::field(remote, "粘贴对方的完整连接码"))
        .child(
            view()
                .flex_row()
                .gap_2()
                .child(ui::action(
                    "接受邀请并生成应答",
                    move || busy.get() || remote.get().trim().is_empty(),
                    move || {
                        let settings = match network.direct_settings() {
                            Ok(s) => s,
                            Err(e) => {
                                status.set(e);
                                return;
                            }
                        };
                        verification.cancel();
                        network.reset();
                        busy.set(true);
                        connected.set(false);
                        session.set(Session::Connecting);
                        local.set(String::new());
                        if answer
                            .try_send(Command::Answer(remote.get_untracked(), settings))
                            .is_err()
                        {
                            busy.set(false);
                            session.set(Session::Failed("操作繁忙".into()));
                        }
                    },
                ))
                .child(ui::action(
                    "应用对方应答",
                    move || busy.get() || remote.get().trim().is_empty(),
                    move || {
                        verification.cancel();
                        if accept
                            .try_send(Command::Accept(remote.get_untracked()))
                            .is_err()
                        {
                            status.set("操作繁忙，请重试".into());
                        }
                    },
                )),
        )
        .child(network.panel(network_commands, remote, local, connected, busy, status))
        .child(call.view(call_commands, connected))
        .child(diagnostics);
    let nav = move || {
        view()
            .gap_1()
            .items_center()
            .child(ui::nav_item(
                "消息",
                Icon::Chat,
                move || page.get() == Page::Messages,
                move || page.set(Page::Messages),
            ))
            .child(ui::nav_item(
                "会议",
                Icon::Video,
                move || page.get() == Page::Meeting,
                move || {
                    #[cfg(feature = "experimental-enterprise-meeting")]
                    minimized.set(false);
                    page.set(Page::Meeting);
                },
            ))
            .child(ui::nav_item(
                "通讯录",
                Icon::People,
                move || page.get() == Page::Members,
                move || page.set(Page::Members),
            ))
    };
    let settings_nav = move || {
        ui::nav_item(
            "设置",
            Icon::Gear,
            move || matches!(page.get(), Page::Settings | Page::Diagnostics),
            move || page.set(Page::Settings),
        )
    };
    let mic_commands = commands.clone();
    let camera_commands = commands.clone();
    let screen_commands = commands;
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_status =
        ui::meeting::privacy_controls(meeting_bridge.state(), meeting_bridge.sender());
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_status = view();
    let status_strip = view()
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap_3()
        .px_4()
        .py_2()
        .style_when(
            move || {
                !session_alert()
                    && session.get() != Session::Connecting
                    && !call.needs_stop()
                    && !meeting_attention()
                    && !identity.get().signed_in
            },
            |style| style.hidden(),
        )
        .child(when(
            move || identity.get().signed_in,
            move || {
                button()
                    .on_press(move || account_open.set(!account_open.get_untracked()))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(move || theme().card)
                    .child(text(move || {
                        identity
                            .get()
                            .workspace
                            .unwrap_or_else(|| "选择工作区".into())
                    }))
            },
        ))
        .child(view().flex_1())
        .child(when(
            move || session_alert() || session.get() == Session::Connecting,
            move || {
                ui::status_dot(
                    move || {
                        if session_alert() {
                            "已离线".into()
                        } else {
                            "正在连接".into()
                        }
                    },
                    session_alert,
                )
            },
        ))
        .child(when(
            move || call.needs_stop(),
            move || {
                button()
                    .on_press(move || media_open.set(!media_open.get_untracked()))
                    .px_3()
                    .py_2()
                    .rounded(px(12.0))
                    .bg(move || theme().destructive)
                    .child(
                        text(move || {
                            let sources = call
                                .occupied_sources()
                                .into_iter()
                                .map(|source| match source {
                                    Source::Microphone => "麦克风",
                                    Source::Camera => "摄像头",
                                    Source::Screen => "共享屏幕",
                                })
                                .collect::<Vec<_>>();
                            if sources.is_empty() {
                                "媒体状态".into()
                            } else {
                                sources.join(" · ")
                            }
                        })
                        .text_color(rgb(0xFFFFFF).to_hsla()),
                    )
            },
        ))
        .child(meeting_status);
    let media_actions = view()
        .flex_row()
        .flex_wrap()
        .gap_2()
        .px_4()
        .py_2()
        .style_when(
            move || !media_open.get() || !call.needs_stop(),
            |style| style.hidden(),
        )
        .child(call.stop_control(mic_commands, Source::Microphone))
        .child(call.stop_control(camera_commands, Source::Camera))
        .child(call.stop_control(screen_commands, Source::Screen))
        .child(stop_media())
        .child(call.privacy_view());
    let account_panel = scroll()
        .style_when(
            move || !onboarding() && !account_open.get(),
            |style| style.hidden(),
        )
        .style_when(
            move || !onboarding(),
            |style| {
                style
                    .absolute()
                    .top(px(54.0))
                    .right(px(12.0))
                    .w(px(360.0))
                    .max_w(relative(0.94))
                    .bg(theme().background)
                    .rounded(px(12.0))
                    .border_1()
                    .border_color(theme().border)
            },
        )
        .style_when(onboarding, |style| style.flex_1())
        .max_h(px(520.0))
        .child(
            view()
                .w_full()
                .max_w(px(510.0))
                .self_center()
                .gap_4()
                .p_4()
                .child(when(
                    move || !onboarding(),
                    move || {
                        ui::secondary("关闭账号面板", || false, move || account_open.set(false))
                    },
                ))
                .child(when(onboarding, || {
                    view()
                        .items_center()
                        .gap_3()
                        .child(ui::brand_mark(56.0))
                        .child(
                            text("吉吉 · 团队协同")
                                .text_size(px(25.0))
                                .font_weight(FontWeight::BOLD),
                        )
                        .child(ui::note(|| "登录与选择工作区".into()))
                }))
                .child(account),
        );
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        feature = "experimental-native-roster-sfu"
    ))]
    let account_panel = account_panel.child(when(onboarding, move || {
        ui::secondary(
            "以访客身份加入",
            || false,
            move || {
                guest_mode.set(true);
                page.set(Page::Meeting);
            },
        )
    }));
    view()
        .flex_1()
        .p_safe_area()
        .bg(move || theme().background)
        .text_color(move || theme().foreground)
        .child(when(
            move || quick_jump.get() && !onboarding(),
            move || {
                nsh_base::dialog()
                    .on_cancel(move || quick_jump.set(false))
                    .child(
                        ui::card()
                            .child(ui::page_title("快速跳转"))
                            .child(ui::search_field(directory_search, "按姓名或邮箱查找成员"))
                            .child(ui::action(
                                "查看通讯录结果",
                                || false,
                                move || {
                                    quick_jump.set(false);
                                    page.set(Page::Members);
                                },
                            ))
                            .child(nav().flex_row())
                            .child(settings_nav())
                            .child(ui::secondary(
                                "关闭快速跳转",
                                || false,
                                move || quick_jump.set(false),
                            )),
                    )
            },
        ))
        .child(
            view()
                .flex_1()
                .flex_row()
                .style_when(onboarding, |style| style.hidden())
                .child(when(wide, move || {
                    view()
                        .w(px(ui::RAIL_WIDTH))
                        .min_w(px(ui::RAIL_WIDTH))
                        .py(px(14.0))
                        .gap_2()
                        .items_center()
                        .border_r_1()
                        .border_color(move || theme().sidebar_border)
                        .bg(move || theme().sidebar)
                        .child(ui::brand_mark(ui::RAIL_BRAND))
                        .child(view().h(px(10.0)))
                        .child(nav())
                        .child(view().flex_1())
                        .child(settings_nav())
                        .child(when(
                            move || identity.get().signed_in,
                            move || {
                                button()
                                    .accessibility_label("账号")
                                    .on_press(move || {
                                        account_open.set(!account_open.get_untracked())
                                    })
                                    .child(ui::avatar(|| "我".to_owned(), 30.0))
                            },
                        ))
                }))
                .child(when(
                    move || wide() && page.get().shows_conversation_column() && !team_messages(),
                    move || {
                        view()
                            .w(px(ui::SESSION_COLUMN))
                            .min_w(px(ui::SESSION_COLUMN))
                            .px_4()
                            .py_4()
                            .border_r_1()
                            .border_color(move || theme().border)
                            .bg(move || theme().background)
                            .child(conversation_list())
                    },
                ))
                .child(
                    view()
                        .flex_1()
                        .child(status_strip)
                        .child(media_actions)
                        .child(
                            scroll()
                                .test_id("conversation-scroll")
                                .flex_1()
                                .style_when(
                                    move || !page.get().uses_content_scroll(),
                                    |style| style.hidden(),
                                )
                                .child(
                                    view()
                                        .w_full()
                                        .max_w(px(ui::CONTENT_MAX))
                                        .self_center()
                                        .p(px(28.0))
                                        .gap_4()
                                        .child(when(
                                            move || page.get() == Page::Diagnostics,
                                            move || {
                                                ui::secondary(
                                                    "返回设置",
                                                    || false,
                                                    move || page.set(Page::Settings),
                                                )
                                            },
                                        ))
                                        .child(meeting_page)
                                        .child(members_page)
                                        .child(settings_page)
                                        .child(diagnostics_page),
                                ),
                        )
                        .child(
                            view()
                                .flex_1()
                                .style_when(
                                    move || page.get().uses_content_scroll(),
                                    |style| style.hidden(),
                                )
                                .child(
                                    scroll()
                                        .style_when(
                                            move || !team_messages(),
                                            |style| style.hidden(),
                                        )
                                        .child(chat),
                                )
                                .child(messages_page),
                        ),
                ),
        )
        .child(meeting_mini_bar)
        .child(account_panel)
        .child(when(
            move || !wide() && !onboarding(),
            move || {
                view()
                    .flex_row()
                    .items_center()
                    .justify_around()
                    .px_2()
                    .py_1()
                    .border_t_1()
                    .border_color(move || theme().sidebar_border)
                    .bg(move || theme().sidebar)
                    .child(nav().flex_row())
                    .child(settings_nav())
            },
        ))
}

fn bubble_fill(mine: bool) -> AdaptiveColor {
    if mine {
        rgba(ui::GOLD_TINT).to_hsla().into()
    } else {
        theme().card
    }
}

fn bubble_border(mine: bool) -> AdaptiveColor {
    if mine {
        rgba(ui::GOLD_TINT).to_hsla().into()
    } else {
        theme().border
    }
}

fn status_color(failed: bool) -> AdaptiveColor {
    if failed {
        theme().destructive
    } else {
        theme().muted_foreground
    }
}

#[cfg(manual_update_preview)]
#[component]
pub fn App() -> impl IntoElement {
    collaboration()
}

/// 发布入口：在验证并持久化可信更新策略之前，不创建协作会话或网络线程。
#[cfg(not(manual_update_preview))]
#[component]
pub fn App() -> impl IntoElement {
    apply_theme();
    let ready = signal(false);
    let gate = signal(update_gate::GateState::default());
    let update_viewport_height = signal(0.0_f32);
    check_update(ready, gate);
    view()
        .flex_1()
        .child(when(
            move || !ready.get(),
            move || {
                view()
                    .flex_1()
                    .p_safe_area()
                    .bg(move || theme().background)
                    .text_color(move || theme().foreground)
                    .child(
                        scroll()
                            .test_id("update-scroll")
                            .flex_1()
                            .on_layout(move |bounds: &Bounds<Points>| {
                                let height = bounds.size.height.0;
                                if update_viewport_height.get_untracked() != height {
                                    update_viewport_height.set(height);
                                }
                            })
                            .child(
                                view()
                                    // Center when space permits; grow and scroll on short windows.
                                    .min_h(move || px(update_viewport_height.get()))
                                    .p_4()
                                    .justify_center()
                                    .items_center()
                                    .gap_4()
                                    .child(image(ui::brand()).w(px(64.0)).h(px(64.0)))
                                    .child(text("吉吉 · 安全更新").text_size(px(24.0)))
                                    .child(text(move || gate.get().status))
                                    .child(when(
                                        move || !gate.get().hint.is_empty(),
                                        move || {
                                            text(move || gate.get().hint)
                                                .text_color(move || theme().muted_foreground)
                                        },
                                    ))
                                    .child(ui::action(
                                        "重新检查更新",
                                        move || !gate.get().can_retry,
                                        move || {
                                            // 检查进行中不接受重复点击；按钮本身此时也是禁用的。
                                            if gate.get_untracked().in_flight {
                                                return;
                                            }
                                            check_update(ready, gate);
                                        },
                                    ))
                                    .child(
                                        text("更新完成前不可进入协作空间。")
                                            .text_color(move || theme().muted_foreground),
                                    ),
                            ),
                    )
            },
        ))
        .child(when(move || ready.get(), collaboration))
}

/// 发起一次更新检查：只有可信策略校验通过才解除锁定。
/// 失败时保持锁定并恢复「重新检查更新」的可点状态，等待用户重试。
#[cfg(not(manual_update_preview))]
fn check_update(ready: Signal<bool>, gate: Signal<update_gate::GateState>) {
    ready.set(false);
    gate.update(|state| state.begin_check());
    let events = startup::source();
    spawn(async move {
        let mut terminal = false;
        while let Ok(event) = events.recv().await {
            match event {
                startup::Event::Status(text) => gate.update(|state| state.on_status(text)),
                startup::Event::Ready => {
                    terminal = true;
                    gate.update(|state| state.on_ready());
                    ready.set(true);
                }
                startup::Event::Failed { reason, hint } => {
                    terminal = true;
                    gate.update(|state| state.on_failed(reason, hint));
                }
            }
        }
        // 通道关闭却没有终态：同样保持锁定并允许重新检查。
        if !terminal {
            gate.update(|state| state.on_interrupted());
        }
    });
}

fn apply_theme() {
    if let Ok(tokens) = nsh_base::tokens_of(Some(include_str!("../theme.json"))) {
        nsh_core::element::set_tokens(tokens);
    }
}

/// 仅供已打包媒体Provider的Android实验宿主保留JNI导出。
#[cfg(all(target_os = "android", feature = "android-native-media"))]
pub fn ensure_android_media_linked() {
    surreal_ck_native_media_platform::android::ensure_linked();
}
