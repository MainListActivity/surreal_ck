//! Surreal 协作客户端：NSH 原生界面，无 WebView。
#[cfg(all(
    feature = "customer-collaboration",
    any(
        feature = "experimental-native-roster-sfu",
        all(not(target_os = "macos"), feature = "experimental-enterprise-meeting")
    )
))]
compile_error!(
    "Customer packages may use native meetings only on macOS; non-Mac packages must use Web meetings."
);
#[cfg(all(
    feature = "customer-collaboration",
    target_os = "macos",
    not(feature = "experimental-enterprise-meeting")
))]
compile_error!("macOS customer packages must include the native meeting feature.");
#[cfg(all(target_os = "android", feature = "android-native-media"))]
mod android_call_bridge;
#[cfg(all(target_os = "android", feature = "android-documents"))]
pub mod android_documents;
#[cfg(all(target_os = "android", feature = "android-native-oauth"))]
pub mod android_oauth;
#[cfg(all(target_os = "android", feature = "experimental-native-roster-sfu"))]
pub mod android_roster_sfu;
// The marker only installs geometry observers in the explicitly isolated
// debug Linux example. Release and all ordinary app builds use the original
// element unchanged.
#[macro_export]
macro_rules! low_window_probe {
    ($label:expr, $element:expr) => {{
        let element = $element;
        #[cfg(all(
            debug_assertions,
            target_os = "linux",
            feature = "desktop",
            feature = "experimental-enterprise-files"
        ))]
        let element = if $crate::low_window_probe::enabled() {
            let reference = element_ref();
            $crate::low_window_probe::measure($label, reference);
            element.element_ref(&reference)
        } else {
            element
        };
        element
    }};
}
// These additional real-control measurements are exclusive to the locale
// acceptance fixture. Existing geometry and production layout are untouched.
#[macro_export]
macro_rules! locale_control_probe {
    ($name:expr, $element:expr) => {{
        let element = $element;
        #[cfg(all(
            debug_assertions,
            target_os = "linux",
            feature = "desktop",
            feature = "experimental-enterprise-files"
        ))]
        let element = if std::env::args().any(|a| a == "--language-from-host") {
            let reference = element_ref();
            $crate::low_window_probe::measure($name, reference);
            element.element_ref(&reference)
        } else {
            element
        };
        element
    }};
}
// Extra text-box measurement is exclusive to the host-locale fixture. Do not
// pollute the established pixel comparison or legacy geometry samples.
#[macro_export]
macro_rules! locale_label_probe {
    ($name:expr, $element:expr) => {{
        let element = $element;
        #[cfg(all(
            debug_assertions,
            target_os = "linux",
            feature = "desktop",
            feature = "experimental-enterprise-files"
        ))]
        let element = if std::env::args().any(|a| a == "--language-from-host") {
            let reference = element_ref();
            let probe = match $name {
                "消息" => "locale-label-messages",
                "会议" => "locale-label-meetings",
                "通讯录" => "locale-label-contacts",
                "文件" => "locale-label-files",
                "设置" => "locale-label-settings",
                _ => unreachable!("locale probe is only for fixed shared navigation"),
            };
            $crate::low_window_probe::measure(probe, reference);
            element.element_ref(&reference)
        } else {
            element
        };
        element
    }};
}
mod bridge;
mod call_bridge;
mod call_ui;
pub mod collaboration;
#[cfg(feature = "experimental-enterprise-signaling")]
mod collaboration_assistant_dialog;
pub mod collaboration_contacts;
pub mod collaboration_files;
mod collaboration_member_dialogs;
#[cfg(feature = "experimental-enterprise-signaling")]
pub mod collaboration_message;
#[cfg(feature = "experimental-enterprise-signaling")]
pub mod collaboration_panels;
pub mod collaboration_settings_dialogs;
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
#[cfg(manual_update_preview)]
mod github_update_ui;
mod identity_ui;
mod lang;
pub mod local_time;
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
#[doc(hidden)]
pub mod low_window_probe;
#[cfg(feature = "experimental-enterprise-meeting")]
mod meeting_actor;
pub mod model;
mod motion;
mod network_config;
mod network_ui;
#[cfg(feature = "experimental-enterprise-signaling")]
mod reliable;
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
mod shell;
#[cfg_attr(manual_update_preview, allow(dead_code))]
mod startup;
mod ui;
#[cfg(not(manual_update_preview))]
mod update_gate;
mod verification_ui;
mod window_title;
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
    install_localized_window_title();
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
    let status = signal(bridge::DisplayStatus::from("离线"));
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
    let team_files_page = move || page.get() == Page::Files && team_messages();
    let quick_jump = signal(false);
    let settings = collaboration_settings_dialogs::model::Flow::new();
    let initial_identity = identity.get_untracked();
    let previous_settings_host = stored((
        page.get_untracked(),
        initial_identity.signed_in,
        initial_identity.workspace_slug,
    ));
    effect(move || {
        let current = identity.get();
        let host = (page.get(), current.signed_in, current.workspace_slug);
        let changed = previous_settings_host.replace(host.clone()) != host;
        if changed || current.loading || account_open.get() || onboarding() {
            settings.close();
        }
    });
    let open_settings = move || {
        let summary = identity.get_untracked();
        if collaboration_settings_dialogs::model::formal_settings_available(
            team_messages(),
            guest_mode.get_untracked(),
            &summary,
        ) {
            account_open.set(false);
            quick_jump.set(false);
            settings.open();
        } else {
            // The standalone, guest and unconfigured enterprise client retain
            // their original full settings page and all existing actions.
            settings.close();
            page.set(Page::Settings);
        }
    };
    on_key("mod+k", move |_| {
        if !onboarding() && !settings.is_open() {
            quick_jump.set(!quick_jump.get_untracked());
        }
    });
    on_key("escape", move |_| {
        account_open.set(false);
        media_open.set(false);
        quick_jump.set(false);
        settings.close();
    });
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_bridge = meeting_actor::Bridge::new();
    #[cfg(feature = "experimental-enterprise-meeting")]
    let minimized = signal(false);
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_entry = ui::meeting::EntryContext {
        scope: signal(None),
        prejoin: signal(None),
        pending: signal(None),
        room_receipt: signal(None),
        invites_ready: signal(false),
        marker: false,
    };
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
                            Session::Failed(bridge::Failure::app(format!("连接状态 {s}")))
                        } else {
                            Session::Offline
                        });
                    }
                    status.set(format!("连接状态：{s}").into());
                }
                Update::Error(s) => {
                    files.failed();
                    sending.set(false);
                    busy.set(false);
                    messages.update(|m| first_screen::failed(m));
                    if !connected.get_untracked() {
                        session.set(Session::Failed(s.clone()));
                    }
                    status.set(bridge::DisplayStatus::Failed(s));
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
        if !settings.allows_submit() {
            return;
        }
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
    let wide = || !shell::narrow();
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
            first_screen::visible_conversations_for(
                lang::english(),
                connected.get(),
                &query.get(),
                filter.get(),
            )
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
                        text(lang::known_label("消息"))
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
                        move || lang::known(empty().0).to_owned(),
                        move || lang::known(empty().1).to_owned(),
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
                        .child(ui::avatar(|| lang::known("直").to_owned(), 40.0))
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
                                .child(ui::note(move || session.get().line_for(lang::english()))),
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
                    .child(ui::avatar(|| lang::known("直").to_owned(), 36.0))
                    .child(
                        view()
                            .flex_1()
                            .gap_1()
                            .child(
                                text(move || first_screen::direct_conversation().title)
                                    .text_size(px(17.0))
                                    .font_weight(FontWeight::BOLD),
                            )
                            .child(ui::note(move || session.get().line_for(lang::english()))),
                    )
            },
        ))
        .child(when(
            move || !connected.get() && messages.get().is_empty(),
            move || {
                ui::empty_state(
                    Icon::Chat,
                    || lang::known(first_screen::NO_CONVERSATION).to_owned(),
                    || lang::known(first_screen::NO_CONVERSATION_HINT).to_owned(),
                )
                .flex_1()
                .child(
                    text(move || session.get().line_for(lang::english()))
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
                    .child(ui::note(|| {
                        lang::known(first_screen::EMPTY_MESSAGES).to_owned()
                    }))
            },
        ))
        .child(
            scroll()
                .max_h(px(220.0))
                .style_when(
                    move || !connected.get() && !files.can_export(),
                    |style| style.hidden(),
                )
                .child(files.panel(file_commands.clone(), connected)),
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
                    motion::appear(220.)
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
                                        local_time::observe();
                                        messages.get().get(index).map_or_else(
                                            String::new,
                                            |message| {
                                                format!(
                                                    "{} · {}",
                                                    if message.mine {
                                                        lang::known("我")
                                                    } else {
                                                        lang::known("对方")
                                                    },
                                                    crate::local_time::display_unconfirmed(
                                                        lang::english(),
                                                        message.time_label()
                                                    )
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
                                                .map(|message| message.label_for(lang::english()))
                                                .unwrap_or_default()
                                        })
                                        .px_4()
                                        .py(px(11.))
                                        .rounded(px(14.))
                                        .style_when(mine, |s| s.rounded_tr(px(4.)))
                                        .style_when(move || !mine(), |s| s.rounded_tl(px(4.)))
                                        .border_1()
                                        .border_color(move || {
                                            if failed() {
                                                theme().destructive
                                            } else {
                                                AdaptiveColor::TRANSPARENT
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
                                            .and_then(|message| {
                                                message
                                                    .status()
                                                    .map(|status| lang::known(status).to_owned())
                                            })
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
        .child(view().px_5().pt(px(8.)).pb(px(16.)).child(ui::composer(
            move || draft.get(),
            move |s| draft.set(s.to_owned()),
            move || {
                settings.page().is_some()
                    || !connected.get()
                    || sending.get()
                    || draft.get().trim().is_empty()
            },
            move || send_message(),
        )));
    let meeting_link =
        move || first_screen::meeting_url(&identity.get(), option_env!("SURREAL_CK_API_BASE_URL"));
    let failed_link = signal(None::<String>);
    let formal_meeting_page = move || {
        page.get() == Page::Meeting && ui::meeting::ready_shell(&identity.get(), guest_mode.get())
    };
    let web_open = move || {
        let Some(url) = meeting_link() else {
            return;
        };
        failed_link.set(None);
        spawn(async move {
            if !open_url(url.clone()).await {
                failed_link.set(Some(url));
            }
        });
    };
    let web_notice = move || {
        if failed_link
            .get()
            .is_some_and(|failed| Some(failed) == meeting_link())
        {
            lang::known("无法打开浏览器，请检查默认浏览器后重试。").to_owned()
        } else if meeting_link().is_none() {
            #[cfg(feature = "experimental-enterprise-meeting")]
            {
                lang::known("网页版会议入口暂不可用，请确认登录和工作区。").to_owned()
            }
            #[cfg(not(feature = "experimental-enterprise-meeting"))]
            {
                lang::known(first_screen::meeting_unavailable(&identity.get())).to_owned()
            }
        } else {
            lang::known("网页版可发起或加入会议、使用麦克风和查看参会人。浏览器可能要求重新登录。")
                .to_owned()
        }
    };
    let web_entry = move || {
        view()
            .gap_2()
            .child(ui::secondary(
                "在浏览器打开工作区会议",
                move || meeting_link().is_none(),
                web_open,
            ))
            .child(ui::notice(web_notice))
    };
    #[cfg(feature = "experimental-enterprise-meeting")]
    let native_meeting_available = {
        let state = meeting_bridge.state();
        move || state.get().capability == ui::meeting::Capability::Available
    };
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_page = view()
        .gap_4()
        // Preserve the existing actionable Web fallback first when native
        // meeting capability is not available.
        .child(when(move || !native_meeting_available(), web_entry))
        .child(ui::meeting::meeting_page_in_shell(
            meeting_bridge.state(),
            meeting_bridge.scoped_sender(meeting_entry.scope),
            meeting_bridge.video(),
            minimized,
            meeting_entry,
            move || page.get() == Page::Meeting,
            move || page.set(Page::Messages),
        ))
        .child(when(native_meeting_available, web_entry));
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_mini_bar = ui::meeting::mini_bar(
        meeting_bridge.state(),
        meeting_bridge.scoped_sender(meeting_entry.scope),
        minimized,
        meeting_entry,
        move || page.set(Page::Meeting),
    );
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_mini_bar = view();
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_page = view()
        .gap_4()
        .child(when(formal_meeting_page, move || {
            ui::meeting::web_only_entry(move || meeting_link().is_some(), web_open, web_notice)
        }))
        .child(when(
            move || !formal_meeting_page(),
            move || {
                view()
                    .gap_4()
                    .child(ui::page_header("会议", || {
                        lang::known("使用网页版会议").to_owned()
                    }))
                    .child(web_entry())
            },
        ));
    // 设置：关于、更新与开发者诊断入口；诊断降到最后，不与普通设置同等显眼。
    let settings_page = view()
        .gap_4()
        .style_when(move || page.get() != Page::Settings, |style| style.hidden())
        .child(ui::page_header("设置", || {
            lang::known(first_screen::PURPOSE).to_owned()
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
                                    text(|| window_title::title(lang::english()))
                                        .text_size(px(15.0))
                                        .font_weight(FontWeight::SEMIBOLD),
                                )
                                .child(
                                    text(|| {
                                        format!(
                                            "{}{}",
                                            lang::copy("当前版本：", "Current version: "),
                                            env!("CARGO_PKG_VERSION")
                                        )
                                    })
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
                    || lang::known(first_screen::DIAGNOSTICS_TITLE).to_owned(),
                    || lang::known(first_screen::DIAGNOSTICS_NOTICE).to_owned(),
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
    let meeting_page = scroll()
        .keyboard_taps(KeyboardTaps::Handled)
        .flex_1()
        .style_when(move || page.get() != Page::Meeting, |style| style.hidden())
        .child(
            view()
                .w_full()
                .items_center()
                .pt(move || {
                    if formal_meeting_page() {
                        ui::meeting::page_padding()
                    } else {
                        px(28.)
                    }
                })
                .pb(px(28.))
                .child(
                    view()
                        .w_full()
                        .max_w(move || {
                            if formal_meeting_page() {
                                ui::meeting::page_width()
                            } else {
                                px((window().width.0 - if wide() { 84. } else { 0. } - 56.)
                                    .clamp(0., ui::CONTENT_MAX - 56.))
                            }
                        })
                        .child(meeting_page),
                ),
        );
    let identity_ui::IdentityPanels {
        account,
        account_confirmation,
        directory,
        file_directory,
        chat,
        diagnostics,
    } = identity_ui::enterprise_identity(
        identity,
        page,
        directory_search,
        identity_ui::MessageNavigation {
            account_open,
            visible: move || page.get() == Page::Messages && team_messages(),
            allow_submit: move || settings.allows_submit(),
            navigate: move |target| {
                if target == Page::Settings {
                    open_settings();
                    return;
                }
                #[cfg(feature = "experimental-enterprise-meeting")]
                if target == Page::Meeting {
                    minimized.set(false);
                }
                page.set(target);
            },
        },
        team_files_page,
        #[cfg(feature = "experimental-enterprise-meeting")]
        &meeting_bridge,
        #[cfg(feature = "experimental-enterprise-meeting")]
        meeting_entry,
        #[cfg(all(
            any(target_os = "linux", target_os = "android"),
            feature = "experimental-native-roster-sfu"
        ))]
        roster_host,
    );
    let contacts_page = move || page.get() == Page::Members;
    let members_page = view()
        .flex_1()
        .min_h(px(0.))
        .style_when(move || !contacts_page(), |style| style.hidden())
        .child(directory);
    // The existing direct/guest file panel remains mounted under its original
    // root. The enterprise index page never mounts another FileTools owner.
    let enterprise_files_page = view()
        .flex_1()
        .min_h(px(0.))
        .style_when(move || !team_files_page(), |style| style.hidden())
        .child(file_directory);
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_diagnostics = {
        let meeting = meeting_bridge.state();
        view()
            .style_when(move || meeting.get().room.is_none(), |style| style.hidden())
            .child(text(lang::known_label("会议选路")))
            .child(text(move || {
                let current = meeting.get();
                let mut lines = Vec::new();
                if current.managed_ice_unavailable {
                    lines.push(lang::known("托管 ICE 配置不可用；新连接仅尝试直连。").to_owned());
                }
                if let Some(room) = current.room {
                    lines.extend(room.members.iter().filter(|member| !member.is_local).map(
                        |member| {
                            format!(
                                "{}：{}",
                                member.display_name_for(lang::english()),
                                member.edge.label_for(lang::english())
                            )
                        },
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
            text(lang::known_label("开发者诊断 · 手动直连"))
                .text_size(px(22.0))
                .font_weight(FontWeight::BOLD),
        )
        .child(ui::note(|| {
            lang::known(first_screen::DIAGNOSTICS_NOTICE).to_owned()
        }))
        .child(meeting_diagnostics)
        .child(
            text(move || status.get().display_for(lang::english()))
                .text_color(move || theme().muted_foreground),
        )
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
                                status.set(e.into());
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
                                status.set(e.into());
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
    let team_message_page = move || page.get() == Page::Messages && team_messages();
    let go = move |target| {
        if target == "设置" {
            open_settings();
            return;
        }
        page.set(match target {
            "会议" => {
                #[cfg(feature = "experimental-enterprise-meeting")]
                minimized.set(false);
                Page::Meeting
            }
            "通讯录" => Page::Members,
            "文件" => Page::Files,
            _ => Page::Messages,
        })
    };
    let nav = move || {
        when(formal_meeting_page, move || {
            ui::meeting::formal_rail(go, move || account_open.set(!account_open.get_untracked()))
        })
        .otherwise(move || {
            shell::rail(
                move || match page.get() {
                    Page::Messages => "消息",
                    Page::Meeting => "会议",
                    Page::Members => "通讯录",
                    Page::Files => "文件",
                    Page::Settings | Page::Diagnostics => "设置",
                },
                go,
                || 0,
                when(
                    move || wide() && identity.get().signed_in,
                    move || {
                        button()
                            .accessibility_label(lang::known_a11y("账号"))
                            .on_press(move || account_open.set(!account_open.get_untracked()))
                            .child(ui::avatar(|| lang::known("我").to_owned(), 36.))
                    },
                ),
            )
        })
    };
    let mic_commands = commands.clone();
    let camera_commands = commands.clone();
    let screen_commands = commands;
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting_status =
        ui::meeting::privacy_controls(meeting_bridge.state(), meeting_bridge.sender());
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting_status = view();
    let compact_message_strip = move || {
        cfg!(feature = "desktop")
            && window().width.0 >= window().height.0
            && (window().width.0 < 360. || window().height.0 < 260.)
            && team_messages()
    };
    let status_strip = view()
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap_3()
        .px_4()
        .py_2()
        .style_when(compact_message_strip, |style| {
            style.px_1().py(px(0.)).gap_1()
        })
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
                    .style_when(compact_message_strip, |style| {
                        style.px_1().py_1().min_w(px(0.))
                    })
                    .rounded(px(8.0))
                    .bg(move || theme().card)
                    .child(text(move || {
                        identity
                            .get()
                            .workspace
                            .unwrap_or_else(|| lang::known("选择工作区").into())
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
                            lang::known("已离线").into()
                        } else {
                            lang::known("正在连接").into()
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
                                    Source::Microphone => lang::known("麦克风"),
                                    Source::Camera => lang::known("摄像头"),
                                    Source::Screen => lang::known("共享屏幕"),
                                })
                                .collect::<Vec<_>>();
                            if sources.is_empty() {
                                lang::known("媒体状态").into()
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
    let account_panel =
        render_account_panel(account, account_confirmation, onboarding, account_open);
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
                            .child(each(
                                || {
                                    vec![
                                        ("消息", Page::Messages),
                                        ("会议", Page::Meeting),
                                        ("通讯录", Page::Members),
                                        ("文件", Page::Files),
                                        ("设置", Page::Settings),
                                    ]
                                },
                                |(name, _)| *name,
                                move |item, _| {
                                    let (name, target) = item.get_untracked();
                                    ui::secondary(
                                        name,
                                        || false,
                                        move || {
                                            quick_jump.set(false);
                                            if target == Page::Settings {
                                                open_settings();
                                            } else {
                                                page.set(target);
                                            }
                                        },
                                    )
                                },
                            ))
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
                .min_h(px(0.))
                .pb(|| px((keyboard_height().0 - safe_area().bottom.0).max(0.)))
                .style_when(onboarding, |style| style.hidden())
                .child(when(move || wide() && !team_message_page() && !contacts_page() && !team_files_page(), nav))
                .child(when(
                    move || wide() && page.get().shows_conversation_column() && !team_messages(),
                    move || {
                        view()
                            .w(motion::sessions_width)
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
                        .style_when(team_messages, |s| s.min_h(px(0.)))
                        .child(status_strip)
                        .child(media_actions)
                        .child(
                            scroll()
                                .test_id("conversation-scroll")
                                .keyboard_taps(KeyboardTaps::Handled)
                                .flex_1()
                                .style_when(
                                    move || !page.get().uses_content_scroll() || page.get() == Page::Meeting || contacts_page() || team_files_page(),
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
                                        .child(
                                            view()
                                                .gap_4()
                                                .style_when(
                                                    move || page.get() != Page::Files,
                                                    |s| s.hidden(),
                                                )
                                                .child(ui::page_title("文件"))
                                                .child(when(
                                                    move || !team_messages() && !connected.get() && !files.can_export(),
                                                    || ui::note(|| lang::known("连接会话后可收发文件").into()),
                                                ))
                                                .child(when(team_messages, move || {
                                                    ui::card()
                                                        .child(ui::note(|| lang::known("在消息中连接成员，在会话下方选择文件或确认接收。桌面单文件上限 1 GiB，Android 上限 256 MiB。").into()))
                                                        .child(ui::action("前往消息收发文件", || false, move || page.set(Page::Messages)))
                                                }))
                                                .child(view().style_when(team_messages, |s| s.hidden()).child(files.panel(file_commands, connected))),
                                        )
                                        .child(settings_page)
                                        .child(diagnostics_page),
                                ),
                        )
                        .child(meeting_page)
                        .child(members_page)
                        .child(enterprise_files_page)
                        .child(
                            view()
                                .flex_1()
                                .style_when(team_messages, |s| s.min_h(px(0.)))
                                .style_when(
                                    move || page.get().uses_content_scroll(),
                                    |style| style.hidden(),
                                )
                                .child(
                                    view()
                                        .flex_1()
                                        .min_h(px(0.))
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
        .child(when(move || !wide() && !onboarding() && !team_message_page() && !contacts_page() && !team_files_page() && keyboard_height().0 == 0., nav))
        .child(account_panel)
        .child(collaboration_settings_dialogs::screen(settings, move |route| {
            use collaboration_settings_dialogs::model::Route;
            match route {
                Route::Account => account_open.set(true),
                Route::Updates => page.set(Page::Settings),
                Route::Diagnostics => page.set(Page::Diagnostics),
            }
        }))
}

// The account overlay must fit the actual available window, not just obey a
// fixed 520px maximum while starting 54px from its top. Keep long content
// scrollable and the separate, authoritative confirmation footer outside it.
fn render_account_panel(
    account: nsh_core::element::AnyElement,
    account_confirmation: nsh_core::element::AnyElement,
    onboarding: impl Fn() -> bool + Copy + 'static,
    account_open: Signal<bool>,
) -> impl IntoElement {
    crate::low_window_probe!("account-panel", view())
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
                    .h(|| {
                        let safe = safe_area();
                        let keyboard = (keyboard_height().0 - safe.bottom.0).max(0.);
                        px(
                            (window().height.0 - safe.top.0 - safe.bottom.0 - keyboard - 54. - 12.)
                                .clamp(0., 520.),
                        )
                    })
                    .bg(theme().background)
                    .rounded(px(12.0))
                    .border_1()
                    .border_color(theme().border)
            },
        )
        .style_when(
            move || {
                !onboarding()
                    && cfg!(feature = "desktop")
                    && window().width.0 >= window().height.0
                    && (window().width.0 < 360. || window().height.0 < 260.)
            },
            |style| {
                style
                    .top(px(4.))
                    .right(px(4.))
                    .w(|| px((window().width.0 - 52.).max(0.)))
                    .h(|| px((window().height.0 - 8.).max(0.)))
            },
        )
        .style_when(onboarding, |style| style.flex_1().max_h(px(520.0)))
        .child(
            scroll()
                .test_id("account-body-scroll")
                .flex_1()
                .min_h(px(0.))
                .child(
                    view()
                        .w_full()
                        .max_w(px(510.0))
                        .self_center()
                        .gap_4()
                        .p_4()
                        .style_when(
                            || {
                                cfg!(feature = "desktop")
                                    && window().width.0 >= window().height.0
                                    && (window().width.0 < 360. || window().height.0 < 260.)
                            },
                            |style| style.gap_2().p_2(),
                        )
                        .child(when(
                            move || !onboarding(),
                            move || {
                                ui::secondary(
                                    "关闭账号面板",
                                    || false,
                                    move || account_open.set(false),
                                )
                            },
                        ))
                        .child(when(onboarding, || {
                            view()
                                .items_center()
                                .gap_3()
                                .child(ui::brand_mark(56.0))
                                .child(
                                    text(|| window_title::title(lang::english()))
                                        .text_size(px(25.0))
                                        .font_weight(FontWeight::BOLD),
                                )
                                .child(ui::note(|| lang::known("登录与选择工作区").into()))
                        }))
                        .child(account),
                ),
        )
        .child(account_confirmation)
}

fn bubble_fill(mine: bool) -> AdaptiveColor {
    AdaptiveColor {
        light: rgba(if mine { 0xffee9cff } else { 0xf4f5f7ff }).to_hsla(),
        dark: if mine {
            rgba(ui::GOLD_TINT).to_hsla()
        } else {
            theme().card.dark
        },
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
    install_localized_window_title();
    update_gate::mount(|| startup::start(startup::private_data_dir()))
}

#[cfg(feature = "desktop")]
fn install_localized_window_title() {
    #[derive(Clone, Copy, Default)]
    struct Installed(bool);
    let installed = global::<Installed>();
    if installed.get_untracked().0 {
        return;
    }
    installed.set(Installed(true));
    let language = lang::current();
    effect(move || nsh_core::element::desktop::set_title(window_title::title(language.get())));
}
#[cfg(not(feature = "desktop"))]
fn install_localized_window_title() {}
fn apply_theme() {
    lang::install();
    local_time::install_refresh();
    if let Ok(tokens) = nsh_base::tokens_of(Some(include_str!("../theme.json"))) {
        nsh_core::element::set_tokens(tokens);
    }
}

/// 仅供已打包媒体Provider的Android实验宿主保留JNI导出。
#[cfg(all(target_os = "android", feature = "android-native-media"))]
pub fn ensure_android_media_linked() {
    surreal_ck_native_media_platform::android::ensure_linked();
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
#[component]
pub fn CollaborationFileControlsFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::file_controls_preview_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
#[component]
pub fn CollaborationLowWindowFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::low_window_preview_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
#[component]
pub fn CollaborationLocalTimeFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::local_time_preview_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationAccountLayoutFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::account_layout_fixture()
}

// Standalone Linux development fixture for the actual message adapter, never a
// route of App, never included in a release build, and never starts auth/network.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationMessageFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::message_formal_fixture()
}

// Standalone Linux contacts fixture for the exact presentation adapter. Not a
// route of App and never compiled into a release build.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[component]
pub fn CollaborationContactsFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::contacts_formal_fixture()
}

// Standalone Linux file-page fixture for the formal presentation adapter.
// Never registered by App or compiled into a release bundle.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[component]
pub fn CollaborationFilesFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::files_formal_fixture()
}

// Independent Linux development fixture of the formal side-panel adapter.
// Explicit synthetic actor replies only; the release App has no such route.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationPanelsFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::panels_formal_fixture()
}

// Dedicated native Linux isolated fixture; never enters a release App route.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
#[component]
pub fn CollaborationConfirmedFileIndexFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::confirmed_file_index_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationMemberDialogsFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::member_dialogs_formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationAssistantDialogFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::assistant_dialog_formal_fixture()
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationChatActivityFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::activity_parallel_fixture()
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[component]
pub fn CollaborationMeetingFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    ui::meeting::formal_fixture()
}

// Standalone group/2 fixture; never a production route.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
#[component]
pub fn CollaborationGroupControlFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    identity_ui::group_control_preview_fixture()
}

/// An isolated route witness for the shared guest/legacy shell. Uses the same
/// rail widget and unchanged Chinese internal route keys, no account/peer.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[component]
pub fn CollaborationLocaleShellFixture() -> impl IntoElement {
    lang::install_fixture();
    apply_theme();
    let page = signal("消息");
    view().flex_1().child(
        view()
            .flex_1()
            .flex_row()
            .style_when(shell::narrow, |style| style.flex_col())
            .child(shell::rail(
                move || page.get(),
                move |target| {
                    page.set(target);
                    eprintln!("locale-route:{target}");
                },
                || 0,
                view(),
            ))
            .child(
                view()
                    .flex_1()
                    .p_4()
                    .child(text("Synthetic route witness · no account/network"))
                    .child(text(move || lang::known(page.get()))),
            ),
    )
}
