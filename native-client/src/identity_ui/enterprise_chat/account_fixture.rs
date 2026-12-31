//! Only the synthetic test/preview root; no identity worker, key store,
//! storage deletion, media or login is created here.
use super::*;

fn state_fixture() -> IdentityViewState {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.epoch = 7;
    state.status = "已登录，当前工作区已确认。".into();
    state.directory.selected_slug = Some("example-workspace".into());
    state.directory.can_chat = true;
    state.directory.workspaces = (0..5)
        .map(|index| WorkspaceChoice {
            pending: false,
            slug: if index == 0 {
                "example-workspace".into()
            } else {
                format!("example-{index}")
            },
            name: format!("合成工作区 {}", index + 1),
            role: "成员",
        })
        .collect();
    state.chat.generation = 4;
    state.chat.phase = ChatPhase::Connected;
    state.chat.member_id = "example-local".into();
    state.chat.peer = Some(MemberChoice {
        id: "example-peer".into(),
        name: "示例同事".into(),
        pending: false,
    });
    state.chat.status = "本机会话连接已建立".into();
    state.chat.direct = Some(
        Direct::new(
            "example-workspace",
            "example-local",
            "example-peer",
            "example-invite",
        )
        .unwrap(),
    );
    state
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn witness_enabled(label: &str) -> bool {
    // No measurement is installed in the real App, only the named standalone
    // Linux preview executable with its explicit visual flag.
    std::env::args().any(|arg| arg == "--account-visual-fixture")
        && matches!(
            label,
            "清除当前私聊记录"
                | "清除当前账号全部本机记录"
                | "取消"
                | "确认永久清除"
                | "关闭账号面板"
        )
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn measure(label: &'static str, reference: ElementRef) {
    spawn(async move {
        let mut last = None;
        loop {
            timer(std::time::Duration::from_millis(250)).await;
            if let Some(found) = reference.measure().await {
                let viewport = window();
                let bounds = (
                    viewport.width.0,
                    viewport.height.0,
                    found.page.x.0,
                    found.page.y.0,
                    found.frame.size.width.0,
                    found.frame.size.height.0,
                );
                if last != Some(bounds) {
                    eprintln!(
                        "account-layout:bounds:{label}:{:.0}x{:.0}:{:.2},{:.2},{:.2},{:.2}",
                        bounds.0, bounds.1, bounds.2, bounds.3, bounds.4, bounds.5
                    );
                    last = Some(bounds);
                }
            }
        }
    });
}

pub(in crate::identity_ui) fn fixture() -> impl IntoElement {
    let state = signal(state_fixture());
    let account_open = signal(true);
    let (commands, input) = async_channel::unbounded();
    let counts = signal((0u32, 0u32, 0u32));
    let stops = signal(0u32);
    let expected = state.get_untracked().chat.direct.unwrap();
    spawn(async move {
        while let Ok(command) = input.recv().await {
            match command {
                Command::Chat(7, 5, Action::ClearLocal(history::ClearTarget::Account)) => {
                    counts.update(|c| c.0 += 1)
                }
                Command::Chat(
                    7,
                    5,
                    Action::ClearLocal(history::ClearTarget::Conversation(conversation, local)),
                ) if conversation == expected.conversation && local == expected.local => {
                    counts.update(|c| c.1 += 1)
                }
                _ => counts.update(|c| c.2 += 1),
            }
        }
    });
    effect(move || {
        let (account, chat, unexpected) = counts.get();
        eprintln!(
            "account-layout:commands:{account}:{chat}:{unexpected}:{}",
            stops.get()
        );
    });
    effect(move || eprintln!("account-layout:open:{}", account_open.get()));
    // Original account content is shared verbatim, including the actual long
    // workspace list. No worker or actual login is started by this fixture.
    let account = account_content(
        state,
        true,
        (commands.clone(), commands.clone(), commands.clone()),
        #[cfg(not(all(target_os = "android", feature = "android-native-oauth")))]
        signal(None),
        #[cfg(feature = "experimental-enterprise-files")]
        crate::enterprise_file_tools::FileTools::new(),
        #[cfg(feature = "experimental-enterprise-media")]
        crate::enterprise_tools::MediaTools::new(),
    );
    let controls = local_clear::controls(state, account_open, commands, move || {
        stops.update(|s| *s += 1)
    });
    let account = account.child(controls.body).into_element(); // fixture-account-body
    let confirmation = controls.footer; // fixture-account-footer
    let panel = crate::render_account_panel(account, confirmation, || false, account_open);
    view()
        .flex_1()
        .p_safe_area()
        .bg(move || nsh_base::theme().background)
        .child(
            view()
                .h(px(22.))
                .flex_shrink_0()
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 原生账号面板隔离夹具").text_size(px(12.))),
        )
        .child(
            view()
                .gap_1()
                .p_3()
                .items_start()
                .child(text(move || {
                    let (account, chat, unexpected) = counts.get();
                    format!("合成清除:{account}:{chat}:{unexpected}:{}", stops.get())
                }))
                .child(ui::secondary(
                    "隔离重新打开",
                    || false,
                    move || account_open.set(true),
                ))
                .child(ui::secondary(
                    "隔离关闭面板",
                    || false,
                    move || account_open.set(false),
                ))
                .child(ui::secondary(
                    "隔离切换身份",
                    || false,
                    move || state.update(|s| s.epoch += 1),
                ))
                .child(ui::secondary(
                    "隔离切换工作区",
                    || false,
                    move || {
                        state.update(|s| s.directory.selected_slug = Some("example-other".into()))
                    },
                ))
                .child(ui::secondary(
                    "隔离切换会话",
                    || false,
                    move || {
                        state.update(|s| {
                            s.chat.direct = Some(
                                Direct::new(
                                    "example-workspace",
                                    "example-local",
                                    "example-other",
                                    "example-other-invite",
                                )
                                .unwrap(),
                            );
                        })
                    },
                ))
                .child(ui::secondary(
                    "隔离权限失效",
                    || false,
                    move || state.update(|s| s.directory.can_chat = false),
                )),
        )
        .child(panel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::{EngineConfig, Root};
    #[component]
    fn Fixture() -> impl IntoElement {
        crate::apply_theme();
        fixture()
    }

    fn open(width: f32, height: f32) -> Result<nsh_testing::Headless, String> {
        let mut app = nsh_testing::Headless::start(EngineConfig::new(Root::of::<Fixture>()))
            .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(width), px(height)))?;
        app.wait_for("关闭账号面板")?;
        Ok(app)
    }
    fn begin(app: &mut nsh_testing::Headless, account: bool) -> Result<(), String> {
        if let Err(error) = app.scroll("id:account-body-scroll", px(520.)) {
            if !error.contains("cannot scroll by") {
                return Err(error);
            }
        }
        app.press(if account {
            "清除当前账号全部本机记录"
        } else {
            "清除当前私聊记录"
        })?;
        app.wait_for("确认永久清除")?;
        app.wait_for("取消")?;
        Ok(())
    }

    #[test]
    fn fixed_second_confirmation_works_at_three_window_sizes() -> Result<(), String> {
        for (width, height) in [(900., 510.), (480., 360.), (360., 800.)] {
            let mut app = open(width, height)?;
            begin(&mut app, true)?;
            if let Err(error) = app.scroll("id:account-body-scroll", px(-420.)) {
                if !error.contains("cannot scroll by") {
                    return Err(error);
                }
            }
            app.wait_for("确认永久清除")?;
            app.wait_for("取消")?;
            app.press("取消")?;
            app.wait_for_gone("确认永久清除", std::time::Duration::from_secs(5))?;
            app.wait_for("text:合成清除:0:0:0:0")?;
            begin(&mut app, true)?;
            app.press("确认永久清除")?;
            app.wait_for("text:合成清除:1:0:0:1")?;
        }
        let mut app = open(900., 510.)?;
        begin(&mut app, false)?;
        app.press("确认永久清除")?;
        app.wait_for("text:合成清除:0:1:0:1")?;
        Ok(())
    }

    #[test]
    fn fixed_confirmation_cannot_survive_identity_or_scope_change() -> Result<(), String> {
        for action in [
            "隔离关闭面板",
            "隔离切换身份",
            "隔离切换工作区",
            "隔离切换会话",
            "隔离权限失效",
        ] {
            let mut app = open(900., 510.)?;
            begin(&mut app, false)?;
            app.press(action)?;
            app.wait_for_gone("确认永久清除", std::time::Duration::from_secs(5))?;
            assert!(app.press("确认永久清除").is_err());
            app.wait_for("text:合成清除:0:0:0:0")?;
        }
        Ok(())
    }
}
