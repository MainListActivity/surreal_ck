//! Read-only file page presentation for the current authenticated workspace.
//! The existing transfer controls stay mounted in their original owner.
use super::*;
use crate::collaboration_files::{self as screen, model as vm};
use crate::first_screen::Page;
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Mount {
    epoch: u64,
    workspace: Option<String>,
    member: Option<String>,
    signed_in: bool,
}

impl Mount {
    fn current(state: &IdentityViewState) -> Self {
        let workspace = state
            .directory
            .selected_slug
            .clone()
            .filter(|_| state.signed_in);
        #[cfg(not(feature = "experimental-enterprise-signaling"))]
        let member = None;
        #[cfg(feature = "experimental-enterprise-signaling")]
        let member = state
            .directory
            .members
            .iter()
            .find(|row| !row.id.is_empty() && state.chat.is_local(&row.id))
            .map(|row| row.id.clone())
            .filter(|_| state.signed_in && state.phase == Phase::Ready);
        Self {
            epoch: state.epoch,
            workspace,
            member,
            signed_in: state.signed_in,
        }
    }

    fn scope(&self) -> vm::Scope {
        vm::Scope {
            account_id: self
                .member
                .clone()
                .map_or(vm::Id::UnresolvedAccount, vm::Id::Live),
            workspace_id: self.workspace.clone().unwrap_or_default(),
            generation: self.epoch,
            provenance: vm::Provenance::Live,
        }
    }

    fn accepts(&self, state: &IdentityViewState, intent: &vm::ScopedIntent) -> bool {
        intent.scope == self.scope() && Self::current(state) == *self
    }
}

fn project(
    state: &IdentityViewState,
    mount: &Mount,
    channel: impl Fn(&IdentityViewState) -> vm::TransferState,
) -> vm::ScreenData {
    let ready = Mount::current(state) == *mount
        && state.signed_in
        && state.phase == Phase::Ready
        && mount.workspace.is_some()
        && !state.directory.member_read_failed
        && !state.directory_switch_failed;
    let account = vm::Account {
        id: mount.scope().account_id,
        name: if ready {
            mount
                .member
                .as_ref()
                .and_then(|id| state.directory.members.iter().find(|row| &row.id == id))
                .map_or_else(|| "当前账号".to_owned(), |row| row.name.clone())
        } else {
            "当前账号".to_owned()
        },
        picture: None,
    };
    vm::ScreenData {
        scope: mount.scope(),
        account,
        // Confirmed transfers and the current channel are not a message
        // attachment index. Do not fabricate a ready-empty index or rows.
        phase: vm::ReadPhase::Unavailable,
        has_snapshot: false,
        entries: Vec::new(),
        query: String::new(),
        unread_total: None,
        account_online: None,
        notice: None,
        current_transfer: Some(if ready {
            channel(state)
        } else {
            vm::TransferState::Unavailable
        }),
    }
}

#[cfg(any(
    not(feature = "experimental-enterprise-files"),
    test,
    all(debug_assertions, target_os = "linux", feature = "desktop")
))]
pub(super) fn formal_panel(
    state: Signal<IdentityViewState>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    channel: impl Fn(&IdentityViewState) -> vm::TransferState + Copy + 'static,
) -> impl IntoElement {
    formal_panel_impl(state, account_open, visible, navigate, channel, None)
}

#[cfg(feature = "experimental-enterprise-files")]
type IndexCommands = Option<async_channel::Sender<Command>>;
#[cfg(not(feature = "experimental-enterprise-files"))]
type IndexCommands = Option<()>;
#[cfg(feature = "experimental-enterprise-files")]
type IndexScope = Option<confirmed_file_index::Scope>;
#[cfg(not(feature = "experimental-enterprise-files"))]
type IndexScope = ();

#[cfg(feature = "experimental-enterprise-files")]
pub(super) fn formal_panel_with_index(
    state: Signal<IdentityViewState>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    channel: impl Fn(&IdentityViewState) -> vm::TransferState + Copy + 'static,
    commands: async_channel::Sender<Command>,
) -> impl IntoElement {
    formal_panel_impl(
        state,
        account_open,
        visible,
        navigate,
        channel,
        Some(commands),
    )
}

fn formal_panel_impl(
    state: Signal<IdentityViewState>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    channel: impl Fn(&IdentityViewState) -> vm::TransferState + Copy + 'static,
    index_commands: IndexCommands,
) -> impl IntoElement {
    #[cfg(feature = "experimental-enterprise-files")]
    let enabled = index_commands.is_some();
    #[cfg(not(feature = "experimental-enterprise-files"))]
    let _ = index_commands;
    view().flex_1().min_h(px(0.)).child(each(
        move || {
            visible()
                .then(|| {
                    let current = state.get();
                    #[cfg(feature = "experimental-enterprise-files")]
                    let index_scope = enabled
                        .then(|| confirmed_file_index::Scope::current(&current, None))
                        .flatten();
                    #[cfg(not(feature = "experimental-enterprise-files"))]
                    let index_scope = ();
                    (Mount::current(&current), index_scope)
                })
                .into_iter()
                .collect::<Vec<_>>()
        },
        |mount: &(Mount, IndexScope)| mount.clone(),
        move |mount, _| {
            let (key, _index_scope) = mount.get_untracked();
            let data = signal(project(&state.get_untracked(), &key, channel));
            let update = key.clone();
            effect(move || {
                let snapshot = state.get();
                if Mount::current(&snapshot) != update || !visible() {
                    return;
                }
                let next = project(&snapshot, &update, channel);
                if next != data.get_untracked() {
                    data.set(next);
                }
            });
            let dispatch = Rc::new(move |intent: vm::ScopedIntent| {
                let snapshot = state.get_untracked();
                if !visible() || !key.accepts(&snapshot, &intent) {
                    return;
                }
                match intent.action {
                    vm::Intent::OpenAccount => account_open.set(true),
                    vm::Intent::Navigate(target) => navigate(match target {
                        vm::Destination::Messages => Page::Messages,
                        vm::Destination::Meetings => Page::Meeting,
                        vm::Destination::Contacts => Page::Members,
                        vm::Destination::Files => Page::Files,
                        vm::Destination::Settings => Page::Settings,
                    }),
                    // No authoritative file index means no actual file target,
                    // search, preview, download, retry or transfer dispatch.
                    _ => {}
                }
            });
            let presentation = screen::Presentation::new(data, dispatch, |_| None);
            #[cfg(feature = "experimental-enterprise-files")]
            let presentation = if let Some(commands) = index_commands.clone() {
                let index = if let Some(scope) = _index_scope {
                    let controller = confirmed_file_index::Controller::new(scope);
                    let index = controller.presentation(state, commands.clone(), visible);
                    controller.request(
                        state,
                        commands,
                        visible,
                        screen::confirmed::Action::Refresh,
                    );
                    index
                } else {
                    let status = signal(confirmed_file_index::unavailable(&state.get_untracked()));
                    effect(move || {
                        let next = confirmed_file_index::unavailable(&state.get());
                        if next != status.get_untracked() {
                            status.set(next);
                        }
                    });
                    screen::confirmed::Presentation::new(status, Rc::new(|_| {}))
                };
                presentation.with_confirmed_index(index)
            } else {
                presentation
            };
            screen::screen(presentation)
        },
    ))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn fixture() -> IdentityViewState {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.epoch = 7;
    state.directory.selected_slug = Some("example-workspace".into());
    #[cfg(feature = "experimental-enterprise-signaling")]
    {
        state.directory.can_chat = true;
    }
    state
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(super) fn formal_fixture() -> impl IntoElement {
    // Development-only fixture of the same formal page. It never connects a
    // peer, selects a path, opens the real app's auth or sends a transfer.
    let state = signal(fixture());
    let account_open = signal(false);
    let navigated = signal(false);
    let unknown = std::env::args().any(|arg| arg == "--formal-unknown");
    #[cfg(feature = "experimental-enterprise-files")]
    let tools = crate::enterprise_file_tools::FileTools::new();
    let channel = move |_snapshot: &IdentityViewState| {
        if unknown {
            // Explicit synthetic unknown state, not a real channel result.
            return vm::TransferState::Unknown;
        }
        #[cfg(feature = "experimental-enterprise-files")]
        {
            tools.presentation_channel(_snapshot.epoch, _snapshot.chat.generation)
        }
        #[cfg(not(feature = "experimental-enterprise-files"))]
        {
            vm::TransferState::Unavailable
        }
    };
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式文件夹具 · 未连接真实文件").text_size(px(12.))),
        )
        .child(when(
            move || navigated.get(),
            || ui::card().child(text("示例 · 已打开消息导航，未开始任何文件传输。")),
        ))
        .child(formal_panel(
            state,
            account_open,
            || true,
            move |target| {
                if std::env::args().any(|arg| arg == "--language-from-host") {
                    eprintln!("locale-route:{target:?}");
                }
                if target == Page::Messages {
                    navigated.set(true);
                }
            },
            channel,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_index_never_becomes_ready_empty_or_a_download_target() {
        let source = fixture();
        let mount = Mount::current(&source);
        for status in [
            vm::TransferState::NoChannel,
            vm::TransferState::Unknown,
            vm::TransferState::Connected,
            vm::TransferState::Unavailable,
        ] {
            let data = project(&source, &mount, |_| status);
            assert_eq!(data.current_transfer, Some(status));
            assert_eq!(data.phase, vm::ReadPhase::Unavailable);
            assert!(!data.has_snapshot);
            assert!(data.visible().is_empty());
            assert!(!data.can_search());
            assert_eq!(data.empty_label(), "文件汇总暂未开通。");
            assert!(data.unread_total.is_none() && data.account_online.is_none());
            assert!(matches!(data.scope.account_id, vm::Id::UnresolvedAccount));
            assert!(data.entries.is_empty());
        }
    }

    #[test]
    fn stale_identity_does_not_read_channel_or_reuse_intent() {
        let mut source = fixture();
        let mount = Mount::current(&source);
        let intent = vm::ScopedIntent {
            scope: mount.scope(),
            action: vm::Intent::Navigate(vm::Destination::Messages),
        };
        assert!(mount.accepts(&source, &intent));
        source.epoch += 1;
        assert!(!mount.accepts(&source, &intent));
        let data = project(&source, &mount, |_| {
            panic!("stale channel must not be read")
        });
        assert_eq!(data.current_transfer, Some(vm::TransferState::Unavailable));
        source.epoch -= 1;
        source.directory.selected_slug = Some("another-workspace".into());
        assert!(!mount.accepts(&source, &intent));
        source.signed_in = false;
        assert!(!mount.accepts(&source, &intent));
    }

    #[component]
    fn NavigationFixture() -> impl IntoElement {
        let state = signal(fixture());
        let count = signal(0_u32);
        view()
            .flex_1()
            .child(formal_panel(
                state,
                signal(false),
                || true,
                move |target| {
                    if target == Page::Messages {
                        count.update(|value| *value += 1);
                    }
                },
                |_| vm::TransferState::NoChannel,
            ))
            .child(text(move || {
                format!("已导航到消息:{}，未发出文件操作", count.get())
            }))
    }

    #[test]
    fn current_transfer_entry_only_uses_normal_message_navigation() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            NavigationFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("前往消息收发文件")?;
        app.press("前往消息收发文件")?;
        app.wait_for("text:已导航到消息:1，未发出文件操作")?;
        assert!(!app.shows("下载文件"));
        assert!(!app.shows("预览文件"));
        Ok(())
    }

    #[test]
    fn english_host_file_navigation_is_not_an_open_or_download_action() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
            Root::of::<NavigationFixture>(),
            true,
        ))
        .map_err(|e| e.to_string())?;
        app.wait_for("role:button[Files]")?;
        app.press("Open Messages to send or receive files")?;
        app.wait_for("text:已导航到消息:1，未发出文件操作")?;
        assert!(!app.shows("Download file"));
        assert!(!app.shows("Open file"));
        Ok(())
    }
}
