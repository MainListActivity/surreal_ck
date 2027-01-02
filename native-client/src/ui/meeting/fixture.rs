//! Isolated presentation witness: uses the actual MeetingState/page and
//! synthetic actor updates, never starts the identity/meeting actor or network.
#[cfg(any(test, feature = "experimental-enterprise-meeting"))]
use super::*;
use nsh_base::button;
use nsh_core::prelude::*;

#[cfg(any(test, feature = "experimental-enterprise-meeting"))]
fn fixture_scope(epoch: u64) -> MeetingUiScope {
    MeetingUiScope {
        identity_epoch: epoch,
        actor_generation: epoch,
        workspace: format!("fixture-workspace-{epoch}"),
        member_id: format!("fixture-member-{epoch}"),
    }
}

#[cfg(any(test, feature = "experimental-enterprise-meeting"))]
fn fixture_room(
    scope: &MeetingUiScope,
    code: String,
    version: u64,
    edge: EdgeStatus,
) -> RoomSnapshot {
    RoomSnapshot {
        room_id: format!("fixture-room-{}", scope.identity_epoch),
        room_code: code,
        version,
        state: RoomState::Active,
        host: scope.member_id.clone(),
        local_join_id: Some("fixture-local-join".into()),
        members: vec![
            MemberView {
                name_fallback: None,
                member_id: scope.member_id.clone(),
                display_name: "夹具成员甲".into(),
                join_id: "fixture-local-join".into(),
                is_host: true,
                is_local: true,
                mic: DeviceState::Off,
                camera: DeviceState::Off,
                sharing: false,
                edge: EdgeStatus::Unknown,
            },
            MemberView {
                name_fallback: None,
                member_id: "fixture-remote-member".into(),
                display_name: "夹具成员乙".into(),
                join_id: "fixture-remote-join".into(),
                is_host: false,
                is_local: false,
                mic: DeviceState::Off,
                camera: DeviceState::Off,
                sharing: false,
                edge,
            },
        ],
    }
}

// Match the real root's signed-in workspace strip and content shell. The
// single extra 22px marker is external to compared content, never in App.
fn shell(
    content: impl IntoElement + 'static,
    work: impl Fn() -> String + 'static,
    witness: impl Fn() -> String + 'static,
    go: impl Fn(&'static str) + Copy + 'static,
) -> impl IntoElement {
    view()
        .flex_1()
        .bg(rgb(0xffffff))
        .child(
            view()
                .h(px(22.))
                .flex_shrink_0()
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(
                    text(move || {
                        if crate::lang::english() {
                            format!("Fixture · No live meeting · {}", witness())
                        } else {
                            format!("示例 · 未连接真实会议 · {}", witness())
                        }
                    })
                    .text_size(px(12.)),
                ),
        )
        .child(
            view()
                .flex_1()
                .min_h(px(0.))
                .flex_row()
                .child(when(
                    || !crate::shell::narrow(),
                    move || super::formal::rail(go, || {}),
                ))
                .child(
                    view()
                        .flex_1()
                        .child(
                            view()
                                .flex_row()
                                .flex_wrap()
                                .items_center()
                                .gap_3()
                                .px_4()
                                .py_2()
                                .child(
                                    button()
                                        .px_3()
                                        .py_2()
                                        .rounded(px(8.))
                                        .bg(move || nsh_base::theme().card)
                                        .child(text(work)),
                                )
                                .child(view().flex_1()),
                        )
                        .child(
                            scroll()
                                .keyboard_taps(KeyboardTaps::Handled)
                                .flex_1()
                                .child(
                                    view()
                                        .w_full()
                                        .items_center()
                                        .pt(super::formal::page_padding)
                                        .pb(px(28.))
                                        .child(
                                            view()
                                                .w_full()
                                                .max_w(super::formal::page_width)
                                                .child(content),
                                        ),
                                ),
                        ),
                ),
        )
        .child(when(crate::shell::narrow, move || {
            super::formal::rail(go, || {})
        }))
}

#[cfg(any(test, feature = "experimental-enterprise-meeting"))]
fn native_fixture() -> impl IntoElement {
    native_fixture_with_navigation(|name| {
        if std::env::args().any(|arg| arg == "--language-from-host") {
            eprintln!("locale-route:{name}");
        }
    })
}

#[cfg(any(test, feature = "experimental-enterprise-meeting"))]
fn native_fixture_with_navigation(go: impl Fn(&'static str) + Copy + 'static) -> impl IntoElement {
    let state = MeetingState::new();
    let initial = fixture_scope(1);
    state.apply(MeetingUpdate::LocalMember(initial.member_id.clone()));
    state.apply(MeetingUpdate::Capability(Capability::Available));
    state.apply(MeetingUpdate::Invitations(vec![Invitation {
        expires_in_seconds: None,
        room_code: "TESTINV1".into(),
        host_name: "夹具邀请成员".into(),
        invited_at: "夹具时间".into(),
    }]));
    let scope = signal(Some(initial));
    let entry = EntryContext {
        scope,
        prejoin: signal(None),
        pending: signal(None),
        room_receipt: signal(None),
        invites_ready: signal(true),
        marker: true,
    };
    let pending = signal(None::<String>);
    let commands = signal(Vec::<MeetingCommand>::new());
    let minimized = signal(false);
    let count = move || commands.get().len();
    effect(move || {
        eprintln!(
            "meeting-fixture:prejoin={:?}",
            entry.prejoin.get().map(|r| r.command)
        );
    });
    effect(move || eprintln!("meeting-fixture:active={}", entry.active_room(&state.get())));
    effect(move || {
        if let Some(room) = state.get().room
            && let Some(remote) = room.members.iter().find(|member| !member.is_local)
        {
            eprintln!("meeting-fixture:edge={:?}", remote.edge);
        }
    });
    effect(move || eprintln!("meeting-fixture:commands={}", count()));
    let key = KeyOptions {
        when: nsh_core::keymap::When::Always,
        ..Default::default()
    };
    on_key_with("f8", key, move |_| {
        // Test-only account/workspace/generation switch. The old display
        // request is deliberately left for the production page to reject.
        let next = fixture_scope(scope.get_untracked().map_or(2, |s| s.identity_epoch + 1));
        state.apply(MeetingUpdate::LocalMember(next.member_id.clone()));
        state.apply(MeetingUpdate::Invitations(vec![]));
        pending.set(None);
        scope.set(Some(next));
    });
    on_key_with(
        "f9",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| {
            // Only an explicit synthetic actor response gives the page a room.
            if let Some(code) = pending.get_untracked()
                && let Some(current) = scope.get_untracked()
            {
                let room = fixture_room(&current, code, 1, EdgeStatus::Connecting);
                state.apply(MeetingUpdate::Snapshot(room.clone()));
                entry.room_receipt.set(RoomReceipt::from_snapshot(
                    current.identity_epoch,
                    current.actor_generation,
                    &room,
                    &state.get(),
                ));
                pending.set(None);
            }
        },
    );
    on_key_with(
        "f10",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| {
            if let Some(mut room) = state.get().room {
                room.version += 1;
                room.members[1].edge = match room.members[1].edge {
                    EdgeStatus::Connecting => EdgeStatus::Failed { retryable: true },
                    EdgeStatus::Failed { .. } => EdgeStatus::Direct,
                    EdgeStatus::Direct => EdgeStatus::Relay,
                    EdgeStatus::Relay => EdgeStatus::Unknown,
                    EdgeStatus::Unknown => EdgeStatus::Connecting,
                };
                state.apply(MeetingUpdate::Snapshot(room.clone()));
                if let Some(current) = scope.get_untracked() {
                    entry.room_receipt.set(RoomReceipt::from_snapshot(
                        current.identity_epoch,
                        current.actor_generation,
                        &room,
                        &state.get(),
                    ));
                }
            }
        },
    );
    on_key_with(
        "f7",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| {
            state.apply(MeetingUpdate::Capability(Capability::Unavailable {
                reason: UnavailableReason::SchemaNotMigrated,
            }));
            scope.set(None);
            entry.invites_ready.set(false);
            pending.set(None);
        },
    );
    let page = meeting_page_in_shell(
        state,
        move |command| {
            state.prepare(&command);
            eprintln!("meeting-fixture:command={command:?}:synthetic-only");
            commands.update(|items| items.push(command.clone()));
            match command {
                MeetingCommand::Create | MeetingCommand::CreateFor { .. } => {
                    pending.set(Some("TESTROOM1".into()));
                }
                MeetingCommand::Join { room_code } => pending.set(Some(room_code)),
                MeetingCommand::SetDevice { source, on } => {
                    // Synthetic actor response only: no capture path is invoked.
                    let device = if on {
                        DeviceState::On
                    } else {
                        DeviceState::Off
                    };
                    state.apply(MeetingUpdate::Device {
                        source,
                        state: device,
                    });
                    if let Some(mut room) = state.get().room
                        && let Some(local) = room.members.iter_mut().find(|member| member.is_local)
                    {
                        match source {
                            Source::Mic => local.mic = device,
                            Source::Camera => local.camera = device,
                            Source::Screen => local.sharing = on,
                        }
                        room.version += 1;
                        state.apply(MeetingUpdate::Snapshot(room.clone()));
                        if let Some(current) = scope.get_untracked() {
                            entry.room_receipt.set(RoomReceipt::from_snapshot(
                                current.identity_epoch,
                                current.actor_generation,
                                &room,
                                &state.get(),
                            ));
                        }
                    }
                }
                MeetingCommand::Leave => state.apply(MeetingUpdate::Left),
                MeetingCommand::End => state.apply(MeetingUpdate::Ended { by_host: true }),
                MeetingCommand::RetryEdge { .. } => {}
                _ => {}
            }
            true
        },
        std::rc::Rc::new(placeholder_video),
        minimized,
        entry,
        || true,
        || {},
    );
    let web_entry = || {
        view()
            .gap_2()
            .child(crate::ui::secondary(
                "在浏览器打开工作区会议",
                || false,
                || eprintln!("meeting-fixture:web-route:synthetic-only"),
            ))
            .child(crate::ui::notice(|| {
                crate::lang::copy("网页版可发起或加入会议、使用麦克风和查看参会人。浏览器可能要求重新登录。", "Use web meetings to start or join, use your microphone, and see participants. Your browser may ask you to sign in again.").into()
            }))
    };
    let native_available = move || state.get().capability == Capability::Available;
    shell(
        view()
            .gap_4()
            .child(when(move || !native_available(), web_entry))
            .child(page)
            .child(when(native_available, web_entry)),
        move || {
            scope.get().map_or_else(
                || "工作区未确认".into(),
                |s| {
                    if crate::lang::english() {
                        format!("Fixture workspace {}", s.identity_epoch)
                    } else {
                        format!("夹具工作区 {}", s.identity_epoch)
                    }
                },
            )
        },
        move || {
            if crate::lang::english() {
                format!("Requests {}", count())
            } else {
                format!("请求 {count}", count = count())
            }
        },
        go,
    )
}

fn fallback_fixture() -> impl IntoElement {
    fallback_fixture_with_navigation(
        |name| {
            if std::env::args().any(|arg| arg == "--language-from-host") {
                eprintln!("locale-route:{name}");
            }
        },
        false,
    )
}

fn fallback_fixture_with_navigation(
    go: impl Fn(&'static str) + Copy + 'static,
    navigation_witness: bool,
) -> impl IntoElement {
    let opened = signal(0u32);
    if navigation_witness {
        effect(move || eprintln!("meeting-fixture:web-open-count={}", opened.get()));
    }
    shell(
        super::formal::web_only_entry(
            || true,
            move || {
                opened.set(opened.get_untracked() + 1);
                eprintln!(
                    "meeting-fixture:web-route={}:synthetic-only",
                    opened.get_untracked()
                );
            },
            || {
                crate::lang::copy("网页版可发起或加入会议、使用麦克风和查看参会人。浏览器可能要求重新登录。", "Use web meetings to start or join, use your microphone, and see participants. Your browser may ask you to sign in again.").into()
            },
        ),
        || crate::lang::copy("夹具工作区", "Fixture workspace").into(),
        move || {
            if crate::lang::english() {
                format!("Web opens {}", opened.get())
            } else {
                format!("网页入口 {}", opened.get())
            }
        },
        go,
    )
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
fn first_chat_navigation_fixture() -> impl IntoElement {
    use crate::first_screen::Page;
    let page = signal(Page::Messages);
    effect(move || eprintln!("meeting-navigation:page={:?}", page.get()));
    let go = move |target| {
        if target == "消息" {
            page.set(Page::Messages);
        }
    };
    #[cfg(feature = "experimental-enterprise-meeting")]
    let meeting = native_fixture_with_navigation(go);
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    let meeting = fallback_fixture_with_navigation(go, true);
    // Like the actual root, retain sibling mounts while the real message
    // adapter's Tool::Meetings dispatch changes Page. No App/actor is started.
    view()
        .flex_1()
        .child(
            view()
                .flex_1()
                .min_h(px(0.))
                .style_when(move || page.get() != Page::Messages, |s| s.hidden())
                .child(crate::identity_ui::meeting_navigation_fixture(page)),
        )
        .child(
            view()
                .flex_1()
                .min_h(px(0.))
                .style_when(move || page.get() != Page::Meeting, |s| s.hidden())
                .child(meeting),
        )
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub fn formal_fixture() -> impl IntoElement {
    #[cfg(feature = "experimental-enterprise-signaling")]
    if std::env::args().any(|arg| arg == "--first-chat-meeting") {
        return first_chat_navigation_fixture().into_element();
    }
    #[cfg(feature = "experimental-enterprise-meeting")]
    {
        native_fixture().into_element()
    }
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    {
        fallback_fixture().into_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::{EngineConfig, Root};
    use nsh_testing::Headless;

    #[component]
    fn Native() -> impl IntoElement {
        crate::lang::current().set(false);
        native_fixture()
    }
    #[component]
    fn Fallback() -> impl IntoElement {
        crate::lang::current().set(false);
        fallback_fixture()
    }

    #[test]
    fn formal_meeting_code_and_scope_contract() {
        assert_eq!(
            super::super::formal::normalized_code(" abc12345 ").as_deref(),
            Some("ABC12345")
        );
        let v2 = format!("V2{}", "A".repeat(64));
        assert_eq!(
            super::super::formal::normalized_code(&v2.to_lowercase()).as_deref(),
            Some(v2.as_str())
        );
        assert!(super::super::formal::normalized_code("123").is_none());
        let scope = fixture_scope(1);
        let mut view = MeetingView::default();
        view.apply(MeetingUpdate::LocalMember(scope.member_id.clone()));
        let request = PrejoinRequest::new(scope.clone(), &view, MeetingCommand::Create);
        assert!(request.valid_for(Some(&scope), &view));
        assert!(!request.valid_for(Some(&fixture_scope(2)), &view));
        view.apply(MeetingUpdate::LocalMember("different-member".into()));
        assert!(!request.valid_for(Some(&scope), &view));
        assert!(!request.valid_for(None, &view));
    }

    #[test]
    fn formal_meeting_real_controls_scoped_until_authoritative_response() -> Result<(), String> {
        let mut app = Headless::start(crate::lang::test_chinese_config(Root::of::<Native>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(922.)))?;
        app.wait_for("text:发起会议")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 0")?;
        app.press("立即开会")?;
        app.wait_for("会前检查")?;
        #[cfg(all(
            feature = "experimental-enterprise-meeting",
            any(target_os = "linux", target_os = "macos", target_os = "windows")
        ))]
        for control in ["预览摄像头", "检测麦克风", "测试扬声器"] {
            app.wait_for(control)?;
            assert!(app.press(control).is_err());
        }
        app.press("切换入会时的麦克风状态")?;
        app.wait_for("入会时开启麦克风")?;
        app.press_key("escape")?;
        assert!(!app.shows("会前检查"));
        app.press("立即开会")?;
        app.wait_for("静音入会")?;
        app.press_key("f8")?;
        app.wait_for("夹具工作区 2")?;
        assert!(!app.shows("会前检查"));
        app.wait_for("示例 · 未连接真实会议 · 请求 0")?;
        assert!(!app.shows("参会人数：2 / 4"));
        app.press("立即开会")?;
        app.wait_for("静音入会")?;
        app.press("切换入会时的麦克风状态")?;
        app.press("确认入会")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 1")?;
        app.wait_for("正在等待会议请求确认；确认前不能再次发起或加入。")?;
        assert!(app.press("立即开会").is_err());
        assert!(app.press("加入").is_err());
        assert!(!app.shows("参会人数：2 / 4"));
        app.press_key("f9")?;
        app.wait_for("参会人数：2 / 4")?;
        app.wait_for("有参会成员正在连接，音视频连通尚未确认。")?;
        app.wait_for("麦克风 · 已开启")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 2")?;
        app.press_key("f10")?;
        app.wait_for("有参会成员连接失败，请查看实际连接状态。")?;
        app.wait_for("重试连接")?;
        app.press("重试连接")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 3")?;
        app.press_key("f10")?;
        app.wait_for("直连")?;
        app.press_key("f10")?;
        app.wait_for("中继")?;
        app.press_key("f10")?;
        app.wait_for("路径未知")?;
        Ok(())
    }

    #[test]
    fn formal_meeting_scope_loss_discards_pending_microphone_intent() -> Result<(), String> {
        let mut app = Headless::start(crate::lang::test_chinese_config(Root::of::<Native>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(922.)))?;
        app.wait_for("text:发起会议")?;
        app.press("立即开会")?;
        app.wait_for("会前检查")?;
        app.press("切换入会时的麦克风状态")?;
        app.press("确认入会")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 1")?;
        assert!(!app.shows("参会人数：2 / 4"));
        app.press_key("f8")?;
        app.wait_for("夹具工作区 2")?;
        app.press_key("f9")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 1")?;
        assert!(!app.shows("参会人数：2 / 4"));
        app.press("立即开会")?;
        app.wait_for("静音入会")?;
        app.press("取消")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 1")?;
        Ok(())
    }

    #[test]
    fn formal_meeting_real_code_invitation_and_capability_changes() -> Result<(), String> {
        let mut app = Headless::start(crate::lang::test_chinese_config(Root::of::<Native>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(922.)))?;
        app.wait_for("id:formal-meeting-code")?;
        app.type_text("id:formal-meeting-code", "123")?;
        assert!(app.press("加入").is_err());
        app.clear("id:formal-meeting-code")?;
        app.type_text("id:formal-meeting-code", "abc12345")?;
        app.press("加入")?;
        app.wait_for("加入会议 · ABC12345")?;
        app.press("取消")?;
        assert!(!app.shows("会前检查"));
        app.clear("id:formal-meeting-code")?;
        let v2 = format!("V2{}", "A".repeat(64));
        app.type_text("id:formal-meeting-code", &v2)?;
        app.press("加入")?;
        app.wait_for("会前检查")?;
        app.press("关闭会前检查")?;
        app.wait_for("示例 · 未连接真实会议 · 请求 0")?;
        app.press("接受邀请并加入")?;
        app.wait_for("加入会议 · TESTINV1")?;
        app.press_key("f7")?;
        app.wait_for(UnavailableReason::SchemaNotMigrated.message())?;
        assert!(!app.shows("会前检查"));
        assert!(app.press("立即开会").is_err());
        assert!(app.press("加入").is_err());
        app.wait_for("示例 · 未连接真实会议 · 请求 0")?;
        Ok(())
    }

    #[test]
    fn formal_meeting_web_only_route_is_not_native_entry() -> Result<(), String> {
        let mut app = Headless::start(crate::lang::test_chinese_config(Root::of::<Fallback>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(360.), px(822.)))?;
        app.wait_for("当前版本的原生会议暂未开放")?;
        assert!(!app.shows("输入会议号"));
        assert!(!app.shows("立即开会"));
        app.press("在浏览器打开工作区会议")?;
        app.wait_for("示例 · 未连接真实会议 · 网页入口 1")?;
        Ok(())
    }
    #[component]
    fn EnglishNative() -> impl IntoElement {
        let language = crate::lang::current();
        language.set(true);
        on_key_with(
            "f6",
            KeyOptions {
                when: nsh_core::keymap::When::Always,
                ..Default::default()
            },
            move |_| {
                language.set(!language.get_untracked());
            },
        );
        native_fixture()
    }
    #[component]
    fn EnglishFallback() -> impl IntoElement {
        crate::lang::current().set(true);
        fallback_fixture()
    }

    #[test]
    fn english_native_meeting_entry_preflight_and_guard() -> Result<(), String> {
        let mut app = Headless::start(EngineConfig::new(Root::of::<EnglishNative>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(922.)))?;
        app.wait_for("text:Start meeting")?;
        app.wait_for("text:Messages")?;
        app.wait_for("text:Contacts")?;
        app.wait_for("Fixture · No live meeting · Requests 0")?;
        app.press("Start meeting")?;
        app.wait_for("Pre-meeting check")?;
        app.wait_for("Camera off by default")?;
        app.wait_for("Join muted")?;
        assert!(!app.shows("会前检查"));
        app.press("Change microphone setting for joining")?;
        app.wait_for("Join with mic on")?;
        app.press_key("f6")?;
        app.wait_for("会前检查")?;
        app.wait_for("入会时开启麦克风")?;
        app.press_key("f6")?;
        app.wait_for("Pre-meeting check")?;
        app.wait_for("Join with mic on")?;
        app.press("Cancel")?;
        app.wait_for("Fixture · No live meeting · Requests 0")?;
        app.press("Start meeting")?;
        app.wait_for("Join muted")?;
        app.press("Confirm and join")?;
        app.wait_for("Fixture · No live meeting · Requests 1")?;
        app.wait_for("Waiting for the meeting request to be confirmed. Do not start or join again until confirmed.")?;
        assert!(app.press("Start meeting").is_err());
        app.press_key("f9")?;
        app.wait_for("Participants: 2 / 4")?;
        app.wait_for(
            "Some participants are connecting. Audio and video connectivity is not yet confirmed.",
        )?;
        app.wait_for("Microphone · Off")?;
        assert!(!app.shows("参会人数：2 / 4"));
        Ok(())
    }

    #[test]
    fn english_web_meeting_entry_is_not_native() -> Result<(), String> {
        let mut app = Headless::start(EngineConfig::new(Root::of::<EnglishFallback>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(360.), px(822.)))?;
        app.wait_for("Native meetings are not available in this version")?;
        assert!(!app.shows("Enter meeting code"));
        assert!(!app.shows("Start meeting"));
        app.press("Open workspace meetings in your browser")?;
        app.wait_for("Fixture · No live meeting · Web opens 1")?;
        Ok(())
    }
}
