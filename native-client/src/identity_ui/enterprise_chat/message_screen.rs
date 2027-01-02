//! Presentation adapter for the existing, verified direct-chat state.
use super::*;
use crate::collaboration_member_dialogs::{self as members_ui, model as member_vm};
use crate::collaboration_message::{
    self as screen,
    input_menus::{self as menus, Menu},
    model as vm,
};
use crate::collaboration_panels::{self as panels_ui, model as pane};
use crate::identity_ui::member_dialog_screen;
pub(in crate::identity_ui) mod group_screen;
#[cfg(all(
    feature = "experimental-enterprise-files",
    any(test, all(debug_assertions, target_os = "linux", feature = "desktop"))
))]
mod local_time_fixture;
mod parallel_screen;
mod side_panels;
#[cfg(all(
    feature = "experimental-enterprise-files",
    debug_assertions,
    target_os = "linux",
    feature = "desktop"
))]
pub(in crate::identity_ui) fn local_time_preview_fixture() -> impl IntoElement {
    local_time_fixture::fixture()
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn activity_parallel_fixture(is_parallel: bool) -> impl IntoElement {
    parallel_screen::isolated_fixture(is_parallel)
}
use crate::first_screen::Page;
use side_panels::{Panels, SearchRequest};
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Mount {
    epoch: u64,
    generation: u64,
    workspace: String,
    member: String,
    conversation: Option<String>,
    can_chat: bool,
}

impl Mount {
    fn current(state: &IdentityViewState) -> Option<Self> {
        if !state.signed_in || state.phase != Phase::Ready {
            return None;
        }
        let chat = &state.chat;
        let conversation = if state.directory.can_chat
            && matches!(chat.phase, ChatPhase::Negotiating | ChatPhase::Connected)
            && chat.direct.as_ref().is_some_and(|direct| {
                !chat.member_id.is_empty()
                    && direct.local == chat.member_id
                    && chat
                        .peer
                        .as_ref()
                        .is_some_and(|peer| peer.id == direct.peer)
            }) {
            chat.conversation_id().map(|id| id.as_str().to_owned())
        } else {
            None
        };
        Some(Self {
            epoch: state.epoch,
            generation: chat.generation,
            workspace: state.directory.selected_slug.clone()?,
            // No guessed identity before the authenticated channel reports its member.
            member: chat.member_id.clone(),
            conversation,
            can_chat: state.directory.can_chat,
        })
    }

    fn scope(&self) -> vm::ScreenScope {
        vm::ScreenScope {
            provenance: vm::Provenance::Live,
            account_id: self.member.clone(),
            workspace_id: self.workspace.clone(),
            generation: self.generation,
        }
    }

    fn accepts(&self, state: &IdentityViewState, intent: &vm::ScopedIntent) -> bool {
        intent.scope == self.scope() && Self::current(state).as_ref() == Some(self)
    }

    fn owns(&self, conversation: &str) -> bool {
        self.can_chat && self.conversation.as_deref() == Some(conversation)
    }
}

#[cfg(test)]
fn project(state: &IdentityViewState, mount: &Mount) -> vm::ScreenData {
    project_for(state, mount, false)
}
fn project_for(state: &IdentityViewState, mount: &Mount, english: bool) -> vm::ScreenData {
    let chat = &state.chat;
    let account = vm::Person {
        id: mount.member.clone(),
        name: state
            .directory
            .members
            .iter()
            .find(|member| member.id == mount.member)
            .map_or_else(
                || crate::lang::known_for(english, "当前账号").to_owned(),
                |member| member.name.clone(),
            ),
        picture: None,
    };
    let mut conversations = Vec::new();
    // The legacy direct mode retains only its verified bound conversation.
    // Do not interpret per-peer in-memory caches as an authorized history index.
    if let Some(id) = mount.conversation.as_ref()
        && let Some(peer) = chat.peer.as_ref()
        && Mount::current(state).as_ref() == Some(mount)
    {
        let other = vm::Person {
            id: peer.id.clone(),
            name: peer.name.clone(),
            picture: None,
        };
        let messages: Vec<_> = chat
            .messages
            .iter()
            .map(|row| vm::Message {
                id: if row.id.as_str().starts_with("local:") {
                    vm::MessageId::LocalPending(row.id.as_str().to_owned())
                } else {
                    vm::MessageId::Stable(row.id.as_str().to_owned())
                },
                sender: if row.mine {
                    account.clone()
                } else {
                    other.clone()
                },
                sequence: None,
                time_label: String::new(),
                time_at: Some(row.at),
                day_label: String::new(), // retain the current time-display contract
                body: row.text.clone(),
                attachment: None, // current file transport is separate; no file history index
                delivery: if !row.mine {
                    if row.id.as_str().starts_with("local:") {
                        vm::Delivery::ReceivedTransient
                    } else {
                        vm::Delivery::Received
                    }
                } else {
                    match row.delivery {
                        Delivery::Sending => vm::Delivery::Sending,
                        Delivery::Sent => vm::Delivery::HandedToChannel,
                        Delivery::Failed => vm::Delivery::Unknown,
                    }
                },
                reactions: None,
            })
            .collect();
        conversations.push(vm::Conversation {
            id: id.clone(),
            title: other.name.clone(),
            picture: None,
            kind: vm::ConversationKind::Direct,
            members: vec![account.clone(), other],
            member_count: Some(2),
            summary: messages
                .last()
                .map_or_else(String::new, |row| row.body.clone()),
            time_label: String::new(),
            time_at: messages.last().and_then(|row| row.time_at),
            unread: chat.activity().and_then(|a| u32::try_from(a.unread).ok()),
            pinned: chat.activity().map(|a| a.pinned),
            muted: chat.activity().map(|a| a.muted),
            activity_writable: chat.activity().is_some() && chat.status.is_empty(),
            text_only: false,
            draft_writable: true,
            latest_received: chat
                .activity()
                .and_then(|a| a.latest.as_ref())
                .map(|id| vm::MessageId::Stable(id.as_str().to_owned())),
            connection_note: if chat.phase == ChatPhase::Connected && chat.status.is_empty() {
                Some(
                    crate::lang::known_for(english, "已与对方连接；这里只显示本机连接情况。")
                        .into(),
                )
            } else {
                Some(crate::lang::known_for(english, "尚未连接对方；无法确认成员是否在线。").into())
            },
            announcement: None,
            messages,
            thread_phase: if chat.phase == ChatPhase::Connected {
                vm::ReadPhase::Ready
            } else {
                vm::ReadPhase::Loading
            },
            draft: chat.draft.clone(),
            can_compose: chat.phase == ChatPhase::Connected
                && !chat.busy
                && chat.draft.len() <= MAX_TEXT_BYTES,
        });
    }
    let selected_id = conversations.first().map(|row| row.id.clone());
    vm::ScreenData {
        scope: mount.scope(),
        account,
        conversations,
        mobile_thread: selected_id.is_some(),
        selected_id,
        list_phase: if mount.conversation.is_some() {
            vm::ReadPhase::Ready
        } else {
            vm::ReadPhase::Unavailable
        },
        parallel_mode: false,
        list_status: None,
        query: String::new(),
        filter: vm::Filter::All,
        expanded_composer: false,
        notice: if !mount.can_chat {
            Some("当前工作区暂不可用。".into())
        } else if !chat.status.is_empty() {
            Some(crate::lang::display_status(english, &chat.status))
        } else {
            None
        },
    }
}

fn target_for_retry(chat: &ViewState, id: &vm::MessageId) -> Option<usize> {
    let vm::MessageId::Stable(id) = id else {
        return None;
    };
    chat.messages
        .iter()
        .position(|row| row.id.as_str() == id && row.mine && row.delivery == Delivery::Failed)
}

fn target_for_read(chat: &ViewState, id: &vm::MessageId) -> Option<(ConversationId, Change)> {
    let vm::MessageId::Stable(id) = id else {
        return None;
    };
    let activity = chat.activity()?;
    let cid = chat.conversation_id()?.clone();
    let latest = activity
        .latest
        .as_ref()
        .filter(|latest| latest.as_str() == id.as_str() && activity.unread > 0)?;
    chat.messages
        .iter()
        .any(|row| !row.mine && &row.id == latest)
        .then(|| (cid, Change::ReadThrough(latest.clone())))
}

fn no_asset(_: &str) -> Option<String> {
    None
}

// When the mobile keyboard opens, retain the previous real message viewport
// ceiling so the editor/action area remains reachable. The ordinary screen
// has a flexible history viewport and the standalone previews have no cap.
fn compact_history_cap() -> Points {
    let safe = safe_area();
    let available = window().height.0 - safe.top.0 - safe.bottom.0.max(keyboard_height().0);
    px(ui::message_list_height(crate::shell::narrow(), available))
}

// Preserve the existing isolated message fixtures and their original
// assertions. They do not open settings or the real file index unless tested.
#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn formal_panel(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    formal_panel_with_submit_guard(
        state,
        commands,
        account_open,
        visible,
        || true,
        navigate,
        stop_tools,
    )
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
pub(in crate::identity_ui) fn formal_panel_with_submit_guard(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    allow_submit: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    formal_panel_impl(
        state,
        commands,
        account_open,
        visible,
        navigate,
        stop_tools,
        PanelOptions::legacy(allow_submit, false, false, false, false),
    )
}

#[cfg(all(
    feature = "experimental-enterprise-files",
    any(test, all(debug_assertions, target_os = "linux", feature = "desktop"))
))]
pub(in crate::identity_ui) fn formal_panel_with_index(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    allow_submit: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    formal_panel_impl(
        state,
        commands,
        account_open,
        visible,
        navigate,
        stop_tools,
        PanelOptions::legacy(allow_submit, true, false, false, false),
    )
}

pub(in crate::identity_ui) fn formal_panel_with_groups(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
    group: (impl Fn() -> bool + Copy + 'static, group_screen::Controller),
) -> impl IntoElement {
    let (allow_submit, group) = group;
    formal_panel_impl(
        state,
        commands,
        account_open,
        visible,
        navigate,
        stop_tools,
        PanelOptions {
            groups: Some(group),
            ..PanelOptions::legacy(
                allow_submit,
                cfg!(feature = "experimental-enterprise-files"),
                false,
                false,
                false,
            )
        },
    )
}

struct PanelOptions<F> {
    allow_submit: F,
    file_index_enabled: bool,
    member_marker: bool,
    assistant_marker: bool,
    activity_fixture_trace: bool,
    groups: Option<group_screen::Controller>,
}
impl<F> PanelOptions<F> {
    fn legacy(
        allow_submit: F,
        file_index_enabled: bool,
        member_marker: bool,
        assistant_marker: bool,
        activity_fixture_trace: bool,
    ) -> Self {
        Self {
            allow_submit,
            file_index_enabled,
            member_marker,
            assistant_marker,
            activity_fixture_trace,
            groups: None,
        }
    }
}

fn formal_panel_impl(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
    options: PanelOptions<impl Fn() -> bool + Copy + 'static>,
) -> impl IntoElement {
    let PanelOptions {
        allow_submit,
        file_index_enabled,
        member_marker,
        assistant_marker,
        activity_fixture_trace: _activity_fixture_trace,
        groups,
    } = options;
    let parallel = parallel_screen::Controller::new(state, commands.clone());
    let host_visible = visible;
    let visible = move || host_visible() && !parallel.active();
    let setup_open = signal(false);
    let new_dialog = signal(None::<member_vm::Scope>);
    let new_query = signal(String::new());
    let assistant_open = signal(None::<Mount>);
    effect(move || {
        let snapshot = state.get();
        if assistant_open.get().as_ref().is_some_and(|opened| {
            !visible()
                || setup_open.get()
                || new_dialog.get().is_some()
                || !allow_submit()
                || Mount::current(&snapshot).as_ref() != Some(opened)
        }) {
            assistant_open.set(None);
        }
    });
    effect(move || {
        let snapshot = state.get();
        if new_dialog.get().as_ref().is_some_and(|opened| {
            !visible() || member_dialog_screen::scope(&snapshot).as_ref() != Some(opened)
        }) {
            new_dialog.set(None);
            new_query.set(String::new());
        }
    });
    // Keep the original invitation flow reachable: initial enabling does not
    // close setup, a new verified invitation is visible, and successful binding
    // opens the actual thread. The old identity's setup is never restored.
    let previous = signal((0u64, ChatPhase::Off, Vec::<String>::new()));
    effect(move || {
        let identity = state.get();
        let (epoch, chat_phase, invitations) = previous.get_untracked();
        let ids: Vec<_> = identity
            .chat
            .invitations
            .iter()
            .map(|invite| invite.id.clone())
            .collect();
        let binding_opened =
            identity.chat.phase == ChatPhase::Connected && chat_phase != ChatPhase::Connected;
        if !identity.signed_in
            || identity.phase != Phase::Ready
            || !identity.directory.can_chat
            || binding_opened
        {
            setup_open.set(false);
        } else if identity.chat.phase == ChatPhase::Listening
            && ids
                .iter()
                .any(|id| epoch != identity.epoch || !invitations.contains(id))
        {
            new_dialog.set(None);
            setup_open.set(true);
        } else if epoch != identity.epoch {
            setup_open.set(false);
        }
        let next = (identity.epoch, identity.chat.phase, ids);
        if previous.get_untracked() != next {
            previous.set(next);
        }
    });
    let setup_commands = commands.clone();
    let member_commands = commands.clone();
    let legacy = view()
        .flex_1()
        .min_h(px(0.))
        .style_when(move || parallel.active(), |style| style.hidden())
        .child(each(
            move || Mount::current(&state.get()).into_iter().collect::<Vec<_>>(),
            |mount: &Mount| mount.clone(),
            move |mount, _| {
                let key = mount.get_untracked();
                let data = signal(project_for(&state.get_untracked(), &key,crate::lang::english()));
                let menu = signal(None::<Menu>);
                #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                if assistant_marker {
                    effect(move || eprintln!("input-menu-fixture:state={:?}", menu.get()));
                }
                let menu_key = key.clone();
                effect(move || {
                    let snapshot = state.get();
                    let current = data.get();
                    if menu.get().is_some()
                        && (!visible()
                            || !allow_submit()
                            || setup_open.get()
                            || new_dialog.get().is_some()
                            || assistant_open.get().is_some()
                            || Mount::current(&snapshot).as_ref() != Some(&menu_key)
                            || (window().width.0 <= 820. && !current.mobile_thread))
                    {
                        menu.set(None);
                    }
                });
                let panels = Panels::new(&key, &data.get_untracked());
                let update_panels = panels.clone();
                let key_update = key.clone();
                effect(move || {
                    let snapshot = state.get();
                    if Mount::current(&snapshot).as_ref() != Some(&key_update) {
                        return;
                    }
                    let mut projected = project_for(&snapshot, &key_update,crate::lang::english());
                    let previous = data.get_untracked();
                    // Presentation-only preferences live in this mount, never in the
                    // account/storage backend and never survive scope changes.
                    projected.mobile_thread = previous.mobile_thread;
                    projected.expanded_composer = previous.expanded_composer;
                    projected.filter = previous.filter;
                    let before_panel = update_panels.data.get_untracked();
                    let mut next_panel = before_panel.clone();
                    side_panels::refresh_details(&mut next_panel, &key_update, &projected);
                    if projected != previous {
                        data.set(projected);
                    }
                    if next_panel != before_panel {
                        update_panels.data.set(next_panel);
                    }
                    if !visible() && update_panels.data.get_untracked().kind.is_some() {
                        update_panels.open(None);
                    }
                });
                let panel_commands = commands.clone();
                #[cfg(feature = "experimental-enterprise-files")]
                let file_commands = commands.clone();
                let commands = commands.clone();
                let send_panels = panels.clone();
                let message_key = key.clone();
                let send = Rc::new(move |intent: vm::ScopedIntent| {
                    let key = &message_key;
                    let snapshot = state.get_untracked();
                    if !key.accepts(&snapshot, &intent)
                        || assistant_open.get_untracked().is_some()
                        || menu.get_untracked().is_some()
                    {
                        return;
                    }
                    let unavailable = || data.update(|d| d.notice = Some("暂未开通".into()));
                    match intent.action {
                        vm::Intent::OpenConversation(id) if key.owns(&id) => {
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            if std::env::args().any(|arg| arg == "--language-from-host") {
                                eprintln!("locale-route:OpenConversation");
                            }
                            data.update(|d| d.mobile_thread = true);
                        }
                        vm::Intent::BackToList => {
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            if std::env::args().any(|arg| arg == "--language-from-host") {
                                eprintln!("locale-route:BackToList");
                            }
                            send_panels.open(None);
                            data.update(|d| d.mobile_thread = false);
                        }
                        vm::Intent::ReadThrough { conversation, id }
                            if visible()
                                && allow_submit()
                                && lifecycle().name() == "active"
                                && !setup_open.get_untracked()
                                && new_dialog.get_untracked().is_none()
                                && send_panels.data.get_untracked().kind.is_none()
                                && snapshot.chat.status.is_empty()
                                && key.owns(&conversation)
                                && data.get_untracked().selected_id.as_deref() == Some(conversation.as_str())
                                && (!crate::shell::narrow() || data.get_untracked().mobile_thread) =>
                        {
                            if let Some((cid, change)) = target_for_read(&snapshot.chat, &id) {
                                send_action(state, &commands, super::Action::Change(cid, change));
                            }
                        }
                        vm::Intent::ChangeDraft { conversation, text }
                            if key.owns(&conversation) =>
                        {
                            state.update(|s| s.chat.draft = text);
                        }
                        vm::Intent::SubmitDraft { conversation }
                            if key.owns(&conversation)
                                && allow_submit()
                                && new_dialog.get_untracked().is_none()
                                && !setup_open.get_untracked() =>
                        {
                            submit_message(state, &commands, None);
                        }
                        vm::Intent::RetryMessage { conversation, id }
                            if key.owns(&conversation)
                                && allow_submit()
                                && new_dialog.get_untracked().is_none()
                                && !setup_open.get_untracked() =>
                        {
                            if let Some(index) = target_for_retry(&snapshot.chat, &id) {
                                submit_message(state, &commands, Some(index));
                            }
                        }
                        vm::Intent::ToggleComposer => {
                            data.update(|d| d.expanded_composer = !d.expanded_composer)
                        }
                        vm::Intent::OpenTool(vm::Tool::NewConversation) if visible() => {
                            setup_open.set(false);
                            new_query.set(String::new());
                            new_dialog.set(member_dialog_screen::scope(&snapshot));
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            if member_marker {
                                eprintln!("member-dialog-fixture:open=new");
                                if let Some(opened) = new_dialog.get_untracked() {
                                    let result = member_dialog_screen::new_data(
                                        &snapshot,
                                        &opened,
                                        String::new(),
                                        snapshot.chat.phase == ChatPhase::Off,
                                    );
                                    eprintln!(
                                        "member-dialog-fixture:members={}:failure={}:identity={}",
                                        result.matches().len(),
                                        result.failure.is_some(),
                                        opened.local.is_some()
                                    );
                                }
                            }
                        }
                        vm::Intent::OpenTool(
                            tool @ (vm::Tool::Emoji | vm::Tool::Mention | vm::Tool::SendMode),
                        ) if visible()
                            && allow_submit()
                            && key.can_chat
                            && key.conversation.is_some()
                            && new_dialog.get_untracked().is_none()
                            && !setup_open.get_untracked() =>
                        {
                            menu.set(Some(match tool {
                                vm::Tool::Emoji => Menu::Faces,
                                vm::Tool::Mention => Menu::Mention,
                                _ => Menu::SendMode,
                            }));
                        }
                        vm::Intent::OpenTool(vm::Tool::Ask)
                            if visible()
                                && key.can_chat
                                && key.conversation.is_some()
                                && !setup_open.get_untracked()
                                && new_dialog.get_untracked().is_none()
                                && allow_submit() =>
                        {
                            assistant_open.set(Some(key.clone()));
                        }
                        vm::Intent::OpenTool(vm::Tool::Details) => {
                            if !visible() {
                                return;
                            }
                            if key.conversation.is_some() {
                                let kind = (send_panels.data.get_untracked().kind
                                    != Some(pane::PanelKind::Details))
                                .then_some(pane::PanelKind::Details);
                                send_panels.open(kind);
                            } else {
                                // The previous connection settings remain reachable
                                // even before there is an authenticated conversation.
                                setup_open.set(true);
                            }
                        }
                        vm::Intent::OpenTool(vm::Tool::SearchHistory) => {
                            if !visible() {
                                return;
                            }
                            if key.conversation.is_some() {
                                let kind = (send_panels.data.get_untracked().kind
                                    != Some(pane::PanelKind::History))
                                .then_some(pane::PanelKind::History);
                                send_panels.open(kind);
                            } else {
                                data.update(|d| {
                                    d.notice = Some("请先选择会话，再查找本机聊天记录。".into())
                                });
                            }
                        }
                        vm::Intent::OpenTool(vm::Tool::Meetings) => navigate(Page::Meeting),
                        vm::Intent::OpenTool(vm::Tool::ParallelMode) if visible() => setup_open.set(true),
                        vm::Intent::OpenTool(vm::Tool::Contacts) => navigate(Page::Members),
                        vm::Intent::OpenTool(vm::Tool::Files) => navigate(Page::Files),
                        vm::Intent::OpenTool(vm::Tool::Settings) => navigate(Page::Settings),
                        vm::Intent::OpenTool(vm::Tool::Profile) => account_open.set(true),
                        vm::Intent::OpenTool(vm::Tool::Attach | vm::Tool::Picture) => {
                            if cfg!(feature = "experimental-enterprise-files") {
                                data.update(|d| {
                                    d.notice = Some("请使用会话下方的文件收发入口。".into())
                                });
                            } else {
                                unavailable();
                            }
                        }
                        vm::Intent::SelectFilter(filter) => data.update(|d| d.filter = filter),
                        vm::Intent::DismissNotice => data.update(|d| d.notice = None),
                        // No fabricated unread, groups, search hits, files, AI or delivery state.
                        vm::Intent::OpenTool(_)
                        | vm::Intent::Search(_)
                        | vm::Intent::RetryRead(_)
                        | vm::Intent::OpenAttachment { .. } => unavailable(),
                        _ => {}
                    }
                });
                let panel_send = panels.clone();
                let panel_key = key.clone();
                let dispatch_panel = Rc::new(move |intent: pane::ScopedIntent| {
                    let snapshot = state.get_untracked();
                    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                    if _activity_fixture_trace && matches!(&intent.action, pane::Intent::Pin(_) | pane::Intent::Mute(_)) {
                        let current = panel_send.data.get_untracked();
                        // Diagnostics only for the explicitly synthetic X11 fixture.
                        // Avoid identities, messages or credentials and do not
                        // change any authorization or lifecycle condition.
                        eprintln!("chat-activity-fixture:preference-dispatch={:?}:lifecycle={}:visible={}:mount={}:scope={}:details={}:writable={}:status_empty={}:submit_allowed={}:setup_closed={}:member_closed={}:assistant_closed={}:menu_closed={}",
                            intent.action, lifecycle().name(), visible(), Mount::current(&snapshot).as_ref() == Some(&panel_key),
                            panel_send.accepts(&panel_key, &intent), current.kind == Some(pane::PanelKind::Details),
                            current.activity_writable, snapshot.chat.status.is_empty(), allow_submit(), !setup_open.get_untracked(),
                            new_dialog.get_untracked().is_none(), assistant_open.get_untracked().is_none(), menu.get_untracked().is_none());
                    }
                    if !visible()
                        || assistant_open.get_untracked().is_some()
                        || menu.get_untracked().is_some()
                        || Mount::current(&snapshot).as_ref() != Some(&panel_key)
                        || !panel_send.accepts(&panel_key, &intent)
                    {
                        return;
                    }
                    match intent.action {
                        pane::Intent::Close => panel_send.open(None),
                        pane::Intent::Open(kind) => {
                            if panel_send.data.get_untracked().kind.is_some() {
                                panel_send.open(Some(kind));
                            }
                        }
                        pane::Intent::OpenConnectionSettings => {
                            let current = panel_send.data.get_untracked();
                            if current.kind == Some(pane::PanelKind::Details)
                                && current.can_open_connection_settings
                            {
                                panel_send.open(None);
                                setup_open.set(true);
                            }
                        }
                        action @ (pane::Intent::Pin(_) | pane::Intent::Mute(_)) => {
                            let current = panel_send.data.get_untracked();
                            if current.kind != Some(pane::PanelKind::Details)
                                || !current.activity_writable
                                || !snapshot.chat.status.is_empty()
                                || lifecycle().name() != "active"
                                || !allow_submit()
                                || setup_open.get_untracked()
                                || new_dialog.get_untracked().is_some()
                            {
                                return;
                            }
                            if let (Some(cid), Some(activity)) = (snapshot.chat.conversation_id(), snapshot.chat.activity()) {
                                let change = match action {
                                    pane::Intent::Pin(value) if activity.pinned != value => Change::Pin(value),
                                    pane::Intent::Mute(value) if activity.muted != value => Change::Mute(value),
                                    _ => return,
                                };
                                send_action(state, &panel_commands, super::Action::Change(cid.clone(), change));
                            }
                        }
                        pane::Intent::SearchHistory(query) => {
                            panel_send.search(
                                state,
                                panel_key.clone(),
                                panel_commands.clone(),
                                visible,
                                SearchRequest::Keyword(query),
                            );
                        }
                        pane::Intent::LoadMoreHistory => {
                            panel_send.search(
                                state,
                                panel_key.clone(),
                                panel_commands.clone(),
                                visible,
                                SearchRequest::More,
                            );
                        }
                        pane::Intent::ReadAgain(pane::PanelKind::History) => {
                            panel_send.search(
                                state,
                                panel_key.clone(),
                                panel_commands.clone(),
                                visible,
                                SearchRequest::Retry,
                            );
                        }
                        pane::Intent::LocateMessage(id) => {
                            panel_send.locate(&snapshot, &panel_key, &id)
                        }
                        pane::Intent::DismissNotice => panel_send.data.update(|p| p.notice = None),
                        // Other permissions remain outside this direct adapter.
                        _ => {}
                    }
                });
                let pane_data = panels.data;
                let insert_key = key.clone();
                let can_insert = Rc::new(move |index: usize| {
                    let snapshot = state.get();
                    menu.get() == Some(Menu::Faces)
                        && visible()
                        && allow_submit()
                        && !setup_open.get()
                        && new_dialog.get().is_none()
                        && assistant_open.get().is_none()
                        && Mount::current(&snapshot).as_ref() == Some(&insert_key)
                        && insert_key.conversation.is_some()
                        && insert_key.can_chat
                        && snapshot.chat.phase == ChatPhase::Connected
                        && !snapshot.chat.busy
                        && menus::FACES.get(index).is_some_and(|face| {
                            snapshot.chat.draft.len().saturating_add(face.len()) <= MAX_TEXT_BYTES
                        })
                });
                let insert_allowed = can_insert.clone();
                let insert = Rc::new(move |index| {
                    if insert_allowed(index) {
                        // Revalidate the current authorized mount and available
                        // byte budget above; this is only local draft text.
                        state.update(|s| s.chat.draft.push_str(menus::FACES[index]));
                        menu.set(None);
                    }
                });
                let close = Rc::new(move || menu.set(None));
                let menu_hooks = menus::Hooks {
                    toolbar: element_ref(),
                    menu,
                    can_insert,
                    insert,
                    close,
                };
                screen::screen_with_live_panel_slot(
                    screen::Presentation::new(data, send, no_asset)
                        .with_group_entry(groups.map(|group|group.entry()))
                        .with_history_cap(compact_history_cap)
                        .with_history_ref(panels.history_ref())
                        .with_read_visibility(move || visible() && allow_submit() && !account_open.get()
                            && !setup_open.get() && new_dialog.get().is_none()
                            && assistant_open.get().is_none() && menu.get().is_none()
                            && pane_data.get().kind.is_none())
                        .with_input_menu_hooks(menu_hooks),
                    move || {
                        let current = data.get();
                        let panel = pane_data.get();
                        visible()
                            && panel.kind.is_some()
                            && current.scope == panel.scope
                            && current.selected_id.as_ref() == Some(&panel.conversation_id)
                            && (window().width.0 > 820. || current.mobile_thread)
                    },
                    move || {
                        let ui = panels_ui::Presentation::new(
                            pane_data,
                            dispatch_panel.clone(),
                            no_asset,
                        );
                        #[cfg(feature = "experimental-enterprise-files")]
                        let ui = if file_index_enabled {
                            let file_commands = file_commands.clone();
                            ui.with_confirmed_index(move || {
                                // The panel's verified direct mount, not the
                                // displayed name or a guessed conversation ID.
                                let source = state.get_untracked();
                                let target = source
                                    .chat
                                    .conversation_id()
                                    .filter(|id| {
                                        id.as_str() == pane_data.get_untracked().conversation_id
                                    })
                                    .cloned();
                                confirmed_file_index::side_surface(
                                    state,
                                    file_commands.clone(),
                                    move || {
                                        let panel = pane_data.get();
                                        let messages = data.get();
                                        visible()
                                            && panel.kind == Some(pane::PanelKind::Files)
                                            && messages.scope == panel.scope
                                            && messages.selected_id.as_ref()
                                                == Some(&panel.conversation_id)
                                            && (window().width.0 > 820. || messages.mobile_thread)
                                    },
                                    target,
                                )
                                .into_element()
                            })
                        } else {
                            ui
                        };
                        panels_ui::screen(ui)
                    },
                )
            },
        ))
        .child(when(
            move || Mount::current(&state.get()).is_none(),
            || {
                view()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .child(text(crate::lang::known_label("正在读取工作区会话…")))
            },
        ))
        .child(each(
            move || {
                let current = state.get();
                new_dialog
                    .get()
                    .filter(|expected| {
                        visible()
                            && member_dialog_screen::scope(&current).as_ref() == Some(expected)
                    })
                    .into_iter()
                    .collect::<Vec<_>>()
            },
            |scope: &member_vm::Scope| scope.clone(),
            move |scope, _| {
                let commands = member_commands.clone();
                let read = move || {
                    let current = state.get();
                    member_dialog_screen::new_data(
                        &current,
                        &scope.get(),
                        new_query.get(),
                        current.chat.phase == ChatPhase::Off,
                    )
                };
                let dispatch = Rc::new(move |intent_scope: member_vm::Scope, action| {
                    let current = state.get_untracked();
                    let expected = scope.get_untracked();
                    if !visible()
                        || intent_scope != expected
                        || new_dialog.get_untracked().as_ref() != Some(&expected)
                        || member_dialog_screen::scope(&current).as_ref() != Some(&expected)
                    {
                        return;
                    }
                    let current_view = member_dialog_screen::new_data(
                        &current,
                        &expected,
                        new_query.get_untracked(),
                        current.chat.phase == ChatPhase::Off,
                    );
                    use member_vm::Action;
                    match action {
                        Action::Close => new_dialog.set(None),
                        Action::Search(query) => {
                            new_query.set(query);
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            if member_marker {
                                let result = member_dialog_screen::new_data(
                                    &current,
                                    &expected,
                                    new_query.get_untracked(),
                                    current.chat.phase == ChatPhase::Off,
                                );
                                eprintln!(
                                    "member-dialog-fixture:search={}:{}",
                                    result.query,
                                    result.matches().len()
                                );
                            }
                        }
                        Action::Invite(id)
                            if current_view
                                .matches()
                                .iter()
                                .any(|row| row.id == id && row.eligible)
                                && member_dialog_screen::can_invite_now(&current, &id) =>
                        {
                            new_dialog.set(None);
                            setup_open.set(true);
                            send_action(state, &commands, super::Action::Invite(id));
                        }
                        Action::Connect | Action::Relay if current_view.can_connect => {
                            new_dialog.set(None);
                            setup_open.set(true);
                            send_action(
                                state,
                                &commands,
                                if action == Action::Connect {
                                    super::Action::Enable
                                } else {
                                    super::Action::EnableRelay
                                },
                            );
                        }
                        Action::ConnectionSettings if current_view.settings => {
                            new_dialog.set(None);
                            setup_open.set(true);
                            #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                            if member_marker {
                                eprintln!("member-dialog-fixture:route=connection-settings");
                            }
                        }
                        Action::RetryDirectory if current_view.can_retry_directory => {
                            new_dialog.set(None);
                            account_open.set(true);
                        }
                        _ => {}
                    }
                });
                members_ui::new_conversation(read, member_marker, dispatch)
            },
        ))
        .child(each(
            move || {
                let snapshot = state.get();
                assistant_open
                    .get()
                    .filter(|opened| {
                        visible()
                            && !setup_open.get()
                            && new_dialog.get().is_none()
                            && allow_submit()
                            && Mount::current(&snapshot).as_ref() == Some(opened)
                    })
                    .into_iter()
                    .collect::<Vec<_>>()
            },
            |mount: &Mount| mount.clone(),
            move |mount, _| {
                let expected = mount.get_untracked();
                crate::collaboration_assistant_dialog::screen(assistant_marker, move || {
                    if assistant_open.get_untracked().as_ref() == Some(&expected)
                        && Mount::current(&state.get_untracked()).as_ref() == Some(&expected)
                        && visible()
                    {
                        assistant_open.set(None);
                    }
                })
            },
        ))
        .child(when(
            move || visible() && setup_open.get() && Mount::current(&state.get()).is_some(),
            move || {
                let file_availability = if file_index_enabled {
                    "文件汇总仅列出启用后本机确认完成的收发记录；单个文件打开、下载与群文件尚未开通。"
                } else {
                    "文件汇总已支持本机确认记录，当前客户端未启用。"
                };
                nsh_base::dialog()
                    .on_cancel(move || setup_open.set(false))
                    .child(
                        crate::locale_control_probe!("locale-legacy-initial-scroll",scroll())
                            .test_id("team-chat-scroll")
                            .bg(rgb(0xffffff))
                            .keyboard_taps(KeyboardTaps::Handled)
                            .max_h(
                                || px((window().height.0 - keyboard_height().0 - 100.).max(140.)),
                            )
                            .child(panel(state, setup_commands.clone(), stop_tools))
                            .child(
                                view()
                                    .p(px(12.))
                                    .gap_2()
                                    .bg(rgb(0xffffff))
                                    .child(crate::locale_control_probe!("locale-legacy-enable",ui::action(
                                        "启用多会话与在线群聊（文字）",
                                        move || !parallel.can_start(),
                                        move || {
                                            // A live legacy direct/transfer worker must be
                                            // explicitly stopped by its existing controls first.
                                            if parallel.start() { setup_open.set(false); }
                                        },
                                    )))
                                    .child(ui::note(|| crate::lang::known("未读、置顶和免打扰适用于已确认会话。多会话模式仅文字；请先完成原单聊文件收发或通话并确认断开，再启用。").into()))
                                    .child(ui::note(|| crate::lang::known("已连接的单聊可在会话中搜索本机历史；跨会话历史搜索尚未开通。").into()))
                                    .child(ui::note(move || crate::lang::known(file_availability).to_owned()))
                                    .child(ui::secondary(
                                        "关闭连接设置",
                                        || false,
                                        move || setup_open.set(false),
                                    )),
                            ),
                    )
            },
        ));
    view().flex_1().min_h(px(0.)).child(legacy).child(when(
        move || parallel.active(),
        move || {
            parallel.screen_with_groups(
                host_visible,
                allow_submit,
                navigate,
                account_open,
                stop_tools,
                groups.map(|group| group.entry()),
            )
        },
    ))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
pub(in crate::identity_ui) fn member_fixture_source(known: bool) -> IdentityViewState {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.epoch = 7;
    state.directory.selected_slug = Some("example-workspace".into());
    state.directory.workspaces.push(WorkspaceChoice {
        pending: false,
        slug: "example-workspace".into(),
        name: "合成工作区".into(),
        role: "成员",
    });
    state.directory.can_chat = true;
    for (index, name) in [
        "林小满",
        "陈宇",
        "许知夏",
        "陆远",
        "苏晴",
        "周子航",
        "方圆",
        "沈言",
        "顾念",
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("example-member-{index}");
        state.directory.members.push(DirectoryMember {
            id: id.clone(),
            name: name.into(),
            email: format!("member-{index}@example.invalid"),
            pending: index == 8,
            admin: index == 3,
        });
        state.directory.chat_members.push(MemberChoice {
            id,
            name: name.into(),
            pending: index == 8,
        });
    }
    state.chat.generation = 4;
    if known {
        state.chat.phase = ChatPhase::Listening;
        state.chat.member_id = "example-member-3".into();
    }
    state
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn member_new_formal_fixture() -> impl IntoElement {
    let unknown = std::env::args().any(|arg| arg == "--unknown");
    let failed = std::env::args().any(|arg| arg == "--failed");
    let mut source = member_fixture_source(!unknown);
    if failed {
        source.directory.member_read_failed = true;
    }
    let state = signal(source);
    let (commands, events) = async_channel::unbounded();
    spawn(async move {
        while let Ok(command) = events.recv().await {
            if let Command::Chat(epoch, generation, Action::Invite(id)) = command {
                eprintln!("member-dialog-fixture:invite={epoch}:{generation}:{id}:synthetic-only");
            }
        }
    });
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式成员弹层夹具 · 不连接真实成员").text_size(px(12.))),
        )
        .child(formal_panel_impl(
            state,
            commands,
            signal(false),
            || true,
            |_| {},
            || {},
            PanelOptions::legacy(|| true, false, true, false, false),
        ))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn fixture() -> IdentityViewState {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.epoch = 7;
    state.directory.selected_slug = Some("example-workspace".into());
    state.directory.can_chat = true;
    state.chat.generation = 4;
    state.chat.phase = ChatPhase::Connected;
    state.chat.member_id = "example-local".into();
    state.chat.peer = Some(MemberChoice {
        id: "example-peer".into(),
        name: "示例同事".into(),
        pending: false,
    });
    let direct = Direct::new(
        "example-workspace",
        "example-local",
        "example-peer",
        "example-invite",
    )
    .unwrap();
    for (mine, seq, body, delivery) in [
        (false, 1, "收到一条示例消息。", Delivery::Sent),
        (true, 1, "收到，稍后整理。", Delivery::Sent),
        (true, 2, "收到，稍后整理。", Delivery::Sending),
        (true, 3, "未确认的示例消息。", Delivery::Failed),
    ] {
        state.chat.messages.push(Message {
            id: direct.message_id(mine, seq),
            mine,
            text: body.into(),
            delivery,
            at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(9 * 3600),
        });
    }
    state.chat.direct = Some(direct);
    state.chat.sequence = 3;
    state
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn formal_fixture() -> impl IntoElement {
    // This independent development-only root never invokes start(), opens a
    // database, a history vault or a real peer. The exact live adapter sees
    // synthetic authority state; all outgoing actions terminate in a local queue.
    let long_history = std::env::args().any(|arg| arg == "--formal-history");
    let mut source = fixture();
    if long_history {
        let direct = source.chat.direct.as_ref().unwrap();
        source.chat.messages = (1..=48)
            .map(|sequence| Message {
                id: direct.message_id(false, sequence),
                mine: false,
                text: format!("history-row-{sequence:03} · 合成历史"),
                delivery: Delivery::Sent,
                at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(9 * 3600 + sequence),
            })
            .collect();
    }
    let state = signal(source);
    if long_history {
        // The testing host simulates an authoritative incoming snapshot update.
        // F8 is available only in this independently launched synthetic fixture.
        on_key("f8", move |_| {
            state.update(|state| {
                let sequence = state.chat.messages.len() as u64 + 1;
                let direct = state.chat.direct.as_ref().unwrap();
                let row = Message {
                    id: direct.message_id(false, sequence),
                    mine: false,
                    text: format!("history-row-{sequence:03} · 合成历史"),
                    delivery: Delivery::Sent,
                    at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(9 * 3600 + sequence),
                };
                first_screen::record(&mut state.chat.messages, row);
                eprintln!("FORMAL_FIXTURE_APPEND rows={}", state.chat.messages.len());
            });
        });
    }
    let (commands, input) = async_channel::unbounded();
    let _input = stored(input);
    let account_open = signal(false);
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式界面夹具 · 不连接真实会话").text_size(px(12.))),
        )
        .child(formal_panel(
            state,
            commands,
            account_open,
            || true,
            |page| {
                if std::env::args().any(|arg| arg == "--language-from-host") {
                    eprintln!("locale-route:{page:?}");
                }
            },
            || {},
        ))
}

// Reuse the real Live message adapter in a separate navigation fixture. The
// isolated queue must stay empty when the actual meeting rail is pressed.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn meeting_navigation_fixture(page: Signal<Page>) -> impl IntoElement {
    let state = signal(fixture());
    let (commands, input) = async_channel::unbounded();
    let count = signal(0u32);
    effect(move || eprintln!("meeting-navigation:chat-commands={}", count.get()));
    spawn(async move {
        while input.recv().await.is_ok() {
            count.update(|n| *n += 1);
        }
    });
    view()
        .flex_1()
        .min_h(px(0.))
        .child(
            view()
                .h(px(22.))
                .flex_shrink_0()
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式消息与会议导航夹具 · 未连接").text_size(px(12.))),
        )
        .child(formal_panel(
            state,
            commands,
            signal(false),
            move || page.get() == Page::Messages,
            move |target| {
                eprintln!("meeting-navigation:chat-route={target:?}");
                page.set(target);
            },
            || {},
        ))
}

// Actual formal D10 entry with a purely synthetic authorized direct mount.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn assistant_dialog_formal_fixture() -> impl IntoElement {
    let state = signal(fixture());
    effect(move || {
        let snapshot = state.get();
        let draft = &snapshot.chat.draft;
        eprintln!("input-menu-fixture:draft={draft}");
        eprintln!(
            "input-menu-fixture:draft-bytes={}:newlines={}",
            draft.len(),
            draft.matches('\n').count()
        );
    });
    let (commands, input) = async_channel::unbounded();
    spawn(async move {
        while input.recv().await.is_ok() {
            // Every command is unexpected in this isolated D10 demonstration.
            eprintln!("assistant-dialog-fixture:unexpected-command");
        }
    });
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式输入区夹具 · 不连接真实会话").text_size(px(12.))),
        )
        .child(formal_panel_impl(
            state,
            commands,
            signal(false),
            || true,
            |_| {},
            || {},
            PanelOptions::legacy(|| true, false, false, true, false),
        ))
}

// The actual formal UI adapter with a local, explicitly synthetic actor reply.
// Neither this development fixture nor its tests start authentication, a
// real archive, network, filesystem transfer, or another user's conversations.
#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn panels_fixture_inner(diagnostics: bool) -> impl IntoElement {
    use crate::collaboration::history::search::Hit;
    let mut source = fixture();
    let direct = source.chat.direct.as_ref().unwrap().clone();
    source.chat.messages = (1001..=1048)
        .map(|sequence| Message {
            id: direct.message_id(false, sequence),
            mine: false,
            text: if sequence == 1015 {
                "needle 当前窗口合成记录".into()
            } else {
                format!("example-panel-row-{sequence}")
            },
            delivery: Delivery::Sent,
            at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(sequence),
        })
        .collect();
    let current_hit = source.chat.messages[14].clone();
    let state = signal(source);
    let (commands, input) = async_channel::unbounded();
    let count = signal(0u32);
    let attempts = signal(0u32);
    let command_receipt = signal(String::new());
    let late = signal(0u32);
    let failed_read = signal(false);
    let actor_direct = direct.clone();
    spawn(async move {
        while let Ok(command) = input.recv().await {
            if let Command::Chat(epoch, generation, Action::Search(query, reply)) = command {
                count.update(|number| *number += 1);
                let valid = epoch == 7
                    && generation == 4
                    && matches!(&query.target, search::Target::Peer(peer) if peer == "example-peer")
                    && query.before.is_none()
                    && query.limit == 50
                    && !query.text.trim().is_empty();
                let keyword = query.text.trim().to_lowercase();
                command_receipt.set(format!(
                    "查询命令:{}:{}:{valid}",
                    count.get_untracked(),
                    keyword
                ));
                if !valid {
                    let _ = reply.send(Err("成员不可用".into()));
                    continue;
                }
                let make_hit = |seq: u64, body: &str| Hit {
                    sender: actor_direct.peer.clone(),
                    row: Message {
                        id: actor_direct.message_id(false, seq),
                        mine: false,
                        text: body.into(),
                        delivery: Delivery::Sent,
                        at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                    },
                };
                let result = match keyword.as_str() {
                    "needle" => Ok(search::Page {
                        conversation: actor_direct.conversation.clone(),
                        hits: vec![
                            Hit {
                                sender: actor_direct.peer.clone(),
                                row: current_hit.clone(),
                            },
                            make_hit(3, "needle 窗口外合成记录"),
                        ],
                        next: None,
                    }),
                    "denied" => Err("成员不可用".into()),
                    "readfail" if !failed_read.get_untracked() => {
                        failed_read.set(true);
                        Err("无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。".into())
                    }
                    "readfail" => {
                        attempts.update(|number| *number += 1);
                        Ok(search::Page {
                            conversation: actor_direct.conversation.clone(),
                            hits: vec![make_hit(4, "readfail 合成恢复")],
                            next: None,
                        })
                    }
                    "slow" => Ok(search::Page {
                        conversation: actor_direct.conversation.clone(),
                        hits: vec![make_hit(5, "slow 过时合成回复")],
                        next: None,
                    }),
                    "new" => Ok(search::Page {
                        conversation: actor_direct.conversation.clone(),
                        hits: vec![make_hit(6, "new 当前合成回复")],
                        next: None,
                    }),
                    _ => Ok(search::Page {
                        conversation: actor_direct.conversation.clone(),
                        hits: vec![],
                        next: None,
                    }),
                };
                if keyword == "slow" {
                    // Deliberately allow a late synthetic reply; the live UI
                    // must discard it by revision even if it was not cancelled.
                    spawn(async move {
                        timer(std::time::Duration::from_millis(1800)).await;
                        let _ = reply.send(result);
                        late.update(|number| *number += 1);
                    });
                } else {
                    let _ = reply.send(result);
                }
            }
        }
    });
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式侧栏夹具 · 不接真实历史").text_size(px(12.))),
        )
        .child(formal_panel(
            state,
            commands,
            signal(false),
            || true,
            |_| {},
            || {},
        ))
        .child(when(
            move || diagnostics,
            move || {
                view()
                    .child(text(move || command_receipt.get()))
                    .child(text(move || format!("合成重试:{}", attempts.get())))
                    .child(text(move || format!("旧合成回复:{}", late.get())))
            },
        ))
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) fn panels_formal_fixture() -> impl IntoElement {
    panels_fixture_inner(false)
}

#[cfg(all(
    feature = "experimental-enterprise-files",
    any(test, all(debug_assertions, target_os = "linux", feature = "desktop"))
))]
fn file_index_fixture_source() -> IdentityViewState {
    let mut source = fixture();
    source.directory.members = [
        ("example-local", "示例本人"),
        ("example-peer", "示例同事"),
        ("example-other", "示例另一成员"),
    ]
    .into_iter()
    .map(|(id, name)| DirectoryMember {
        id: id.into(),
        name: name.into(),
        email: format!("{id}@example.invalid"),
        admin: false,
        pending: false,
    })
    .collect();
    source
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(in crate::identity_ui) fn file_index_preview_fixture() -> impl IntoElement {
    // Development-only actor responses of the #1422 contract. These are
    // explicitly synthetic receipt projections, not real transfers or a
    // production login. The formal UI controller and scope guards are used.
    let args: Vec<String> = std::env::args().collect();
    let side = args.iter().any(|arg| arg == "--side");
    let empty = args.iter().any(|arg| arg == "--empty");
    let failed = args.iter().any(|arg| arg == "--failed");
    let source = file_index_fixture_source();
    let direct = source.chat.direct.as_ref().unwrap().clone();
    let other = Direct::new(
        "example-workspace",
        "example-local",
        "example-other",
        "example-other-invite",
    )
    .unwrap();
    let state = signal(source);
    let (commands, input) = async_channel::unbounded();
    spawn(async move {
        while let Ok(command) = input.recv().await {
            let Command::Chat(7, 4, Action::Files(query, reply)) = command else {
                continue;
            };
            let valid = query.limit == 50
                && query.before.is_none()
                && if side {
                    query.conversation.as_ref() == Some(&direct.conversation)
                } else {
                    query.conversation.is_none()
                };
            if !valid {
                let _ = reply.send(Err("合成夹具的查询范围不正确".into()));
                continue;
            }
            let rows = if empty || failed {
                Vec::new()
            } else {
                [
                    (&direct, 2, "项目资料.pdf", true, 4096),
                    (
                        if side { &direct } else { &other },
                        1,
                        "进度截图.png",
                        false,
                        32779,
                    ),
                ]
                .into_iter()
                .filter(|(_, _, name, _, _)| {
                    name.to_lowercase().contains(&query.text.to_lowercase())
                })
                .map(
                    |(direct, seq, name, sent, size)| crate::collaboration::history::files::Row {
                        id: format!("isolated-confirmed-{seq}"),
                        transfer_id: format!("isolated-transfer-{seq}"),
                        conversation: direct.conversation.clone(),
                        peer: direct.peer.clone(),
                        name: name.into(),
                        size,
                        sent,
                        at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                    },
                )
                .collect()
            };
            eprintln!(
                "file-index-fixture:scope={},query={},rows={},failure={failed}",
                if side { "conversation" } else { "workspace" },
                query.text,
                rows.len(),
            );
            let _ = reply.send(if failed {
                Err("文件索引不可访问，请检查会话权限或解锁系统密钥库".into())
            } else {
                Ok(files::Page { rows, next: None })
            });
        }
    });
    let main_commands = commands.clone();
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 已确认文件索引夹具 · 未连接真实服务").text_size(px(12.))),
        )
        .child(
            when(
                move || side,
                move || {
                    formal_panel_with_index(
                        state,
                        commands.clone(),
                        signal(false),
                        || true,
                        || true,
                        |_| {},
                        || {},
                    )
                },
            )
            .otherwise(move || {
                file_screen::formal_panel_with_index(
                    state,
                    signal(false),
                    || true,
                    |_| {},
                    |_| crate::collaboration_files::model::TransferState::Unknown,
                    main_commands.clone(),
                )
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formal_activity_projects_muted_unread_and_rejects_stale_read_id() {
        let mut source = fixture();
        let first = source.chat.messages[0].id.clone();
        let mut activity = Activity::default();
        activity.unread = 2;
        activity.pinned = true;
        activity.muted = true;
        activity.latest = Some(first.clone());
        source.chat.activity = Some(activity);
        let mount = Mount::current(&source).unwrap();
        let data = project(&source, &mount);
        assert_eq!(data.unread_total(), Some(2));
        assert_eq!(data.badge_total(), Some(0));
        assert_eq!(data.selected().unwrap().pinned, Some(true));
        let old = vm::MessageId::Stable(first.as_str().into());
        assert!(target_for_read(&source.chat, &old).is_some());
        let newer = source.chat.direct.as_ref().unwrap().message_id(false, 2);
        source.chat.messages.push(Message {
            id: newer.clone(),
            mine: false,
            text: "后到消息".into(),
            delivery: Delivery::Sent,
            at: std::time::SystemTime::now(),
        });
        source.chat.activity.as_mut().unwrap().latest = Some(newer.clone());
        assert!(target_for_read(&source.chat, &old).is_none());
        assert!(
            target_for_read(&source.chat, &vm::MessageId::Stable(newer.as_str().into())).is_some()
        );
        assert!(
            target_for_read(&source.chat, &vm::MessageId::Example(newer.as_str().into())).is_none()
        );
    }

    #[test]
    fn formal_activity_empty_copy_distinguishes_unknown_and_true_empty() {
        let source = fixture();
        let mut data = project(&source, &Mount::current(&source).unwrap());
        data.filter = vm::Filter::Unread;
        assert!(data.visible().is_empty());
        assert_eq!(data.list_empty_label(), "部分未读数量尚未确认");
        data.conversations[0].unread = Some(0);
        assert!(data.visible().is_empty());
        assert_eq!(data.list_empty_label(), "没有未读会话");
        data.filter = vm::Filter::Group;
        assert!(data.visible().is_empty());
        assert_eq!(data.list_empty_label(), "当前列表没有在线群聊");
        data.filter = vm::Filter::All;
        data.conversations.clear();
        data.selected_id = None;
        assert_eq!(data.list_empty_label(), "当前没有已确认会话");
        data.list_phase = vm::ReadPhase::Failed;
        assert_eq!(data.list_empty_label(), "读取失败，请重试。");
    }

    struct ActivityUiSeed {
        state: IdentityViewState,
        commands: async_channel::Sender<Command>,
        updates: async_channel::Receiver<Activity>,
    }

    static ACTIVITY_UI_GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    static ACTIVITY_UI_SEED: std::sync::Mutex<Option<ActivityUiSeed>> = std::sync::Mutex::new(None);

    struct ActivityActor {
        commands: async_channel::Sender<Command>,
        done: std::sync::mpsc::Receiver<()>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for ActivityActor {
        fn drop(&mut self) {
            self.commands.close();
            let finished = self.done.recv_timeout(std::time::Duration::from_secs(5));
            if finished.is_ok()
                || matches!(
                    finished,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
                )
            {
                let result = self.worker.take().unwrap().join();
                if !std::thread::panicking() {
                    result.expect("isolated activity actor failed");
                }
            } else if !std::thread::panicking() {
                panic!("isolated activity actor exceeded cleanup bound");
            }
            drop(ACTIVITY_UI_SEED.lock().unwrap().take());
        }
    }

    #[component]
    fn ActivityUiFixture() -> impl IntoElement {
        let seed = ACTIVITY_UI_SEED
            .lock()
            .unwrap()
            .take()
            .expect("prepared activity fixture");
        let state = signal(seed.state);
        let updates = seed.updates;
        let count = signal(0u32);
        spawn(async move {
            while let Ok(activity) = updates.recv().await {
                state.update(|s| s.chat.activity = Some(activity));
                count.update(|n| *n += 1);
            }
        });
        view()
            .flex_1()
            .child(text(move || {
                let source = state.get();
                let data = project(&source, &Mount::current(&source).unwrap());
                let activity = source.chat.activity().unwrap();
                format!(
                    "活动实证:{}:{}:{}:{}:{:?}",
                    count.get(),
                    activity.unread,
                    activity.pinned,
                    activity.muted,
                    data.badge_total()
                )
            }))
            .child(formal_panel(
                state,
                seed.commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
    }

    #[test]
    fn formal_activity_controls_write_real_isolated_encrypted_archive() -> Result<(), String> {
        use nsh_engine::Root;
        let _gate = ACTIVITY_UI_GATE.lock().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let mut source = fixture();
        let direct = source.chat.direct.as_ref().unwrap().clone();
        let owner = "synthetic-activity-owner";
        let archive = Archive::isolated_ui_test_archive(directory.path(), owner, direct.clone());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            archive.restore().await.unwrap();
            for seq in 1..=2 {
                archive
                    .record(Message {
                        id: direct.message_id(false, seq),
                        mine: false,
                        text: format!("真实隔离收件 {seq}"),
                        delivery: Delivery::Sent,
                        at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                    })
                    .await
                    .unwrap();
            }
            source.chat.messages = archive.restore().await.unwrap();
            source.chat.activity = Some(archive.activity().await.unwrap());
        });
        let (commands, receive) = async_channel::unbounded();
        let (publish, updates) = async_channel::unbounded();
        let (done_tx, done) = std::sync::mpsc::channel();
        let actual = archive.clone();
        let expected = direct.conversation.clone();
        let worker = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                while let Ok(command) = receive.recv().await {
                    let Command::Chat(7, 4, Action::Change(cid, change)) = command else {
                        panic!("unexpected activity command");
                    };
                    assert_eq!(cid, expected);
                    let state = actual.change(change).await.unwrap();
                    if publish.send(state).await.is_err() {
                        break;
                    }
                }
            });
            let _ = done_tx.send(());
        });
        let actor = ActivityActor {
            commands: commands.clone(),
            done,
            worker: Some(worker),
        };
        *ACTIVITY_UI_SEED.lock().unwrap() = Some(ActivityUiSeed {
            state: source,
            commands,
            updates,
        });
        {
            let mut app =
                nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
                    ActivityUiFixture,
                >()))
                .map_err(|e| e.to_string())?;
            app.set_viewport(Size::new(px(1440.), px(900.)))?;
            app.wait_for("text:活动实证:1:0:false:false:Some(0)")?;
            app.wait_for("text:真实隔离收件 2")?;
            app.press("会话详情")?;
            app.press("置顶")?;
            app.wait_for("text:活动实证:2:0:true:false:Some(0)")?;
            app.press("免打扰")?;
            app.press("关闭侧栏")?;
            app.wait_for("text:活动实证:3:0:true:true:Some(0)")?;
        }
        drop(actor);
        runtime.block_on(async {
            let saved = archive.activity().await.unwrap();
            assert_eq!(saved.unread, 0);
            assert!(saved.pinned && saved.muted && saved.reminder().is_none());
            #[cfg(feature = "experimental-enterprise-files")]
            {
                // Existing isolated test-only shared key; a new archive instance
                // must read back the exact real encrypted local activity.
                let reopened = archive.isolated_ui_file_peer(owner, direct);
                reopened.restore().await.unwrap();
                assert_eq!(reopened.activity().await.unwrap(), saved);
            }
        });
        Ok(())
    }

    #[test]
    fn authoritative_projection_keeps_identity_order_and_unknown_capabilities() {
        let fixture = fixture();
        let mount = Mount::current(&fixture).unwrap();
        let display = project(&fixture, &mount);
        let direct = display.selected().unwrap();
        assert_eq!(direct.id, fixture.chat.conversation_id().unwrap().as_str());
        assert_eq!(direct.messages.len(), 4);
        assert_eq!(direct.messages[1].body, direct.messages[2].body);
        assert_ne!(direct.messages[1].id, direct.messages[2].id);
        assert_eq!(direct.messages[0].sender.id, "example-peer");
        assert_eq!(direct.messages[1].sender.id, "example-local");
        assert_eq!(direct.messages[1].delivery, vm::Delivery::HandedToChannel);
        assert_eq!(direct.messages[2].delivery, vm::Delivery::Sending);
        assert_eq!(direct.messages[3].delivery, vm::Delivery::Unknown);
        assert_eq!(display.unread_total(), None);
        assert_eq!(
            (direct.pinned, direct.muted, direct.unread),
            (None, None, None)
        );
        assert!(direct.messages.iter().all(|row| row.attachment.is_none()));
        let mut acknowledged = fixture;
        acknowledged.chat.messages[2].delivery = Delivery::Sent;
        assert_eq!(
            project(&acknowledged, &mount).selected().unwrap().messages[2].id,
            direct.messages[2].id
        );
    }

    #[test]
    fn stale_identity_generation_and_unbound_scope_cannot_target_old_message() {
        let mut state = fixture();
        let key = Mount::current(&state).unwrap();
        let cid = key.conversation.clone().unwrap();
        let intent = vm::ScopedIntent {
            scope: key.scope(),
            action: vm::Intent::SubmitDraft {
                conversation: cid.clone(),
            },
        };
        assert!(key.accepts(&state, &intent) && key.owns(&cid));
        state.epoch += 1;
        assert!(!key.accepts(&state, &intent));
        state.epoch = key.epoch;
        state.chat.generation += 1;
        assert!(!key.accepts(&state, &intent));
        state.chat.generation = key.generation;
        state.directory.can_chat = false;
        let denied = Mount::current(&state).unwrap();
        assert!(!key.accepts(&state, &intent) && !denied.owns(&cid));
        assert!(project(&state, &denied).conversations.is_empty());
        state.signed_in = false;
        assert!(Mount::current(&state).is_none());
    }

    #[component]
    fn SendFixture() -> impl IntoElement {
        let mut source = fixture();
        source.chat.draft = "合成回归 · 只提交一次".into();
        let state = signal(source);
        let (commands, input) = async_channel::unbounded();
        let count = signal(0u32);
        let receipt = signal(String::new());
        spawn(async move {
            while let Ok(command) = input.recv().await {
                if let Command::Chat(epoch, generation, Action::Send(_, row)) = command {
                    count.update(|value| *value += 1);
                    receipt.set(format!("{}:{}", epoch == 7 && generation == 4, row.text));
                }
            }
        });
        view()
            .flex_1()
            .child(formal_panel(
                state,
                commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
            .child(text(move || {
                format!("接收命令:{} {}", count.get(), receipt.get())
            }))
    }

    #[test]
    fn real_message_component_uses_the_existing_submit_once() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            SendFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("发送消息")?;
        app.press("发送消息")?;
        app.wait_for("text:接收命令:1 true:合成回归 · 只提交一次")?;
        assert!(app.press("发送消息").is_err());
        Ok(())
    }

    #[component]
    fn SettingsGuardFixture() -> impl IntoElement {
        use crate::collaboration_settings_dialogs::{self as settings_ui, model::Flow};
        let state = signal(fixture());
        let settings = Flow::new();
        let (commands, events) = async_channel::unbounded();
        let count = signal(0u32);
        let receipt = signal(String::new());
        spawn(async move {
            while let Ok(command) = events.recv().await {
                if let Command::Chat(epoch, generation, Action::Send(_, row)) = command {
                    count.update(|value| *value += 1);
                    receipt.set(format!("{}:{}", epoch == 7 && generation == 4, row.text));
                }
            }
        });
        on_key("escape", move |_| settings.close());
        view()
            .flex_1()
            .child(formal_panel_with_submit_guard(
                state,
                commands,
                signal(false),
                || true,
                move || settings.allows_submit(),
                move |page| {
                    if page == Page::Settings {
                        settings.open();
                    }
                },
                || {},
            ))
            .child(text(move || {
                format!("设置前后草稿：{}", state.get().chat.draft)
            }))
            .child(text(move || {
                format!("设置隔离提交：{}:{}", count.get(), receipt.get())
            }))
            .child(settings_ui::screen(settings, |_| {}))
    }

    #[test]
    fn settings_blocks_the_real_message_submit_without_losing_draft() -> Result<(), String> {
        use nsh_core::prelude::{Size, px};
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            SettingsGuardFixture,
        >()))
        .map_err(|error| error.to_string())?;
        // The desktop layout genuinely exposes the settings rail while the
        // current chat remains mounted. The narrow chat intentionally does not.
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:输入消息，Shift + Enter 换行")?;
        app.type_text("text:输入消息，Shift + Enter 换行", "modal-kept")?;
        app.wait_for("设置")?;
        app.press("设置")?;
        app.wait_for("text:紧凑会话列表")?;
        app.press_key("enter")?;
        // A native modal may reject underlying pointer actions already. If the
        // testing host can still reach them, the same guard must refuse sends.
        let _ = app.press("发送消息");
        let _ = app.press("核对后重发");
        app.press("关闭设置")?;
        app.wait_for("text:设置前后草稿：modal-kept")?;
        app.wait_for("text:设置隔离提交：0:")?;
        assert!(!app.shows("text:紧凑会话列表"));
        app.press("发送消息")?;
        app.wait_for("text:设置隔离提交：1:true:modal-kept")?;
        assert!(app.press("发送消息").is_err());
        Ok(())
    }

    #[component]
    fn AssistantGuardFixture() -> impl IntoElement {
        let state = signal(fixture());
        let (commands, events) = async_channel::unbounded();
        let count = signal(0u32);
        spawn(async move {
            while events.recv().await.is_ok() {
                count.update(|value| *value += 1);
            }
        });
        on_key_with(
            "f8",
            KeyOptions {
                when: nsh_core::keymap::When::Always,
                ..Default::default()
            },
            move |_| state.update(|s| s.chat.generation += 1),
        );
        view()
            .flex_1()
            .child(formal_panel(
                state,
                commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
            .child(text(move || {
                format!("吉吉草稿：{}", state.get().chat.draft)
            }))
            .child(text(move || format!("吉吉事件数：{}", count.get())))
            .child(text(move || {
                format!("吉吉会话代次：{}", state.get().chat.generation)
            }))
    }

    #[test]
    fn formal_assistant_availability_preserves_draft_and_never_dispatches() -> Result<(), String> {
        use nsh_core::prelude::{Size, px};
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            AssistantGuardFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:输入消息，Shift + Enter 换行")?;
        app.type_text("text:输入消息，Shift + Enter 换行", "assistant-kept")?;
        app.wait_for("text:吉吉草稿：assistant-kept")?;
        app.wait_for("问问吉吉")?;
        app.press("问问吉吉")?;
        app.wait_for("text:私聊 AI 暂未开通")?;
        for label in ["回顾最近的消息", "提取评审待办", "帮我起草回复"] {
            app.wait_for(&format!("text:{label}"))?;
            assert!(
                app.press(label).is_err(),
                "Static suggestion is actionable: {label}"
            );
        }
        assert!(!app.shows("插入输入框"));
        app.press_key("enter")?;
        let _ = app.press("发送消息");
        let _ = app.press("核对后重发");
        app.press("关闭问问吉吉")?;
        app.wait_for("text:吉吉草稿：assistant-kept")?;
        app.wait_for("text:吉吉事件数：0")?;
        assert!(!app.shows("text:私聊 AI 暂未开通"));
        app.press("问问吉吉")?;
        app.wait_for("text:私聊 AI 暂未开通")?;
        app.press_key("escape")?;
        assert!(!app.shows("text:私聊 AI 暂未开通"));
        app.wait_for("text:吉吉草稿：assistant-kept")?;
        app.press("问问吉吉")?;
        app.wait_for("text:私聊 AI 暂未开通")?;
        app.press_key("f8")?;
        app.wait_for("text:吉吉会话代次：5")?;
        assert!(!app.shows("text:私聊 AI 暂未开通"));
        app.wait_for("text:吉吉事件数：0")?;
        app.wait_for("text:吉吉草稿：assistant-kept")?;
        Ok(())
    }

    #[test]
    fn formal_input_menus_only_append_local_text_and_show_real_availability() -> Result<(), String>
    {
        use nsh_core::prelude::{Size, px};
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            AssistantGuardFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:输入消息，Shift + Enter 换行")?;
        app.type_text("text:输入消息，Shift + Enter 换行", "menu-kept")?;
        app.wait_for("text:吉吉草稿：menu-kept")?;
        app.press("表情")?;
        app.wait_for(menus::FACES[0])?;
        app.press_key("enter")?;
        app.wait_for("text:吉吉事件数：0")?;
        app.press(menus::FACES[0])?;
        app.wait_for("text:吉吉草稿：menu-kept(＾▽＾)")?;
        assert!(!app.shows(menus::FACES[1]));
        app.press("提及成员")?;
        app.wait_for("text:提及成员暂未开通")?;
        assert!(app.press("提及成员暂未开通").is_err());
        app.press_key("escape")?;
        assert!(!app.shows("text:提及成员暂未开通"));
        app.press("发送方式")?;
        app.wait_for("text:当前固定方式，暂不可切换")?;
        app.wait_for("text:Enter 发送")?;
        app.wait_for("text:Shift + Enter 换行")?;
        assert!(app.press("Ctrl / ⌘ + Enter 发送").is_err());
        app.press_key("enter")?;
        app.wait_for("text:吉吉事件数：0")?;
        app.press_key("escape")?;
        assert!(!app.shows("text:当前固定方式，暂不可切换"));
        app.press("发送方式")?;
        app.wait_for("text:当前固定方式，暂不可切换")?;
        app.press("发送消息")?;
        assert!(!app.shows("text:当前固定方式，暂不可切换"));
        app.wait_for("text:吉吉草稿：menu-kept(＾▽＾)")?;
        app.wait_for("text:吉吉事件数：0")?;
        app.press("表情")?;
        app.wait_for(menus::FACES[0])?;
        app.press_key("f8")?;
        app.wait_for("text:吉吉会话代次：5")?;
        assert!(!app.shows(menus::FACES[1]));
        app.wait_for("text:吉吉草稿：menu-kept(＾▽＾)")?;
        app.wait_for("text:吉吉事件数：0")?;
        app.press("问问吉吉")?;
        app.wait_for("text:私聊 AI 暂未开通")?;
        let _ = app.press("表情");
        assert!(!app.shows(menus::FACES[0]));
        app.press("关闭问问吉吉")?;
        app.wait_for("text:吉吉草稿：menu-kept(＾▽＾)")?;
        app.wait_for("text:吉吉事件数：0")?;
        // After explicit close, the existing real submit path is available
        // again. This fixture only records a synthetic local command.
        app.press("发送消息")?;
        app.wait_for("text:吉吉事件数：1")?;
        app.wait_for("text:吉吉草稿：")?;
        Ok(())
    }

    #[test]
    fn formal_input_menus_retry_is_available_after_explicit_close() -> Result<(), String> {
        use nsh_core::prelude::{Size, px};
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            AssistantGuardFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("发送方式")?;
        app.press("发送方式")?;
        app.wait_for("text:当前固定方式，暂不可切换")?;
        app.press_key("escape")?;
        assert!(!app.shows("text:当前固定方式，暂不可切换"));
        app.wait_for("text:吉吉事件数：0")?;
        app.press("核对后重发")?;
        app.wait_for("text:吉吉事件数：1")?;
        Ok(())
    }

    #[component]
    fn ConnectionFixture() -> impl IntoElement {
        let mut source = fixture();
        source.chat = ViewState {
            generation: 4,
            ..ViewState::default()
        };
        let state = signal(source);
        let (commands, input) = async_channel::unbounded();
        let receipt = signal(String::new());
        spawn(async move {
            while let Ok(command) = input.recv().await {
                match command {
                    Command::Chat(epoch, generation, Action::Enable) => {
                        receipt.set(format!("启用命令:{epoch}:{generation}"));
                        // Use the real state transition with synthetic actor replies.
                        state.update(|s| {
                            s.chat
                                .apply(generation, Update::Listening("example-local".into()));
                            s.chat.apply(
                                generation,
                                Update::Inbox(vec![Invitation {
                                    id: "example-invite".into(),
                                    sender: "example-peer".into(),
                                    name: "示例同事".into(),
                                }]),
                            );
                        });
                    }
                    Command::Chat(epoch, generation, Action::Accept(invitation)) => {
                        receipt.set(format!("接受命令:{epoch}:{generation}:{invitation}"));
                        state.update(|s| {
                            s.chat
                                .apply(generation, Update::Negotiating("合成协商".into()));
                            let direct = Direct::new(
                                "example-workspace",
                                "example-local",
                                "example-peer",
                                &invitation,
                            )
                            .unwrap();
                            let message = Message {
                                id: direct.message_id(false, 1),
                                mine: false,
                                text: "合成连接历史".into(),
                                delivery: Delivery::Sent,
                                at: std::time::UNIX_EPOCH,
                            };
                            s.chat.apply(
                                generation,
                                Update::Bound(
                                    direct,
                                    vec![message],
                                    LeaseObserver::test_only(true),
                                ),
                            );
                            s.chat
                                .apply(generation, Update::Open(LeaseObserver::test_only(true)));
                        });
                    }
                    _ => {}
                }
            }
        });
        view()
            .flex_1()
            .child(formal_panel(
                state,
                commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
            .child(text(move || receipt.get()))
    }

    #[test]
    fn existing_listen_and_accept_flow_opens_the_bound_conversation() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ConnectionFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("新建会话")?;
        app.press("新建会话")?;
        app.wait_for("连接团队会话")?;
        app.press("连接团队会话")?;
        app.wait_for("text:启用命令:7:5")?;
        app.wait_for("收到的邀请")?;
        app.wait_for("查看邀请详情")?;
        app.press("查看邀请详情")?;
        app.wait_for("接受已选邀请")?;
        app.press("接受已选邀请")?;
        app.wait_for("text:接受命令:7:5:example-invite")?;
        app.wait_for("text:合成连接历史")?;
        assert!(app.press("关闭连接设置").is_err());
        Ok(())
    }

    #[test]
    fn older_peer_text_is_not_an_archived_stable_id() {
        let mut source = fixture();
        first_screen::received(&mut source.chat.messages, "旧端合成消息".into());
        let display = project(&source, &Mount::current(&source).unwrap());
        let last = display.selected().unwrap().messages.last().unwrap();
        assert!(matches!(&last.id, vm::MessageId::LocalPending(id) if id.starts_with("local:")));
        assert_eq!(last.delivery, vm::Delivery::ReceivedTransient);
        assert_eq!(
            source.chat.messages.last().unwrap().id.as_str(),
            match &last.id {
                vm::MessageId::LocalPending(id) => id.as_str(),
                _ => unreachable!(),
            }
        );
    }

    #[test]
    fn retry_requires_current_failed_own_stable_id() {
        let state = fixture();
        let project = project(&state, &Mount::current(&state).unwrap());
        let rows = &project.selected().unwrap().messages;
        assert_eq!(target_for_retry(&state.chat, &rows[3].id), Some(3));
        for row in &rows[..3] {
            assert_eq!(target_for_retry(&state.chat, &row.id), None);
        }
        assert_eq!(
            target_for_retry(&state.chat, &vm::MessageId::Example("example".into())),
            None
        );
    }

    #[component]
    fn PanelsFixture() -> impl IntoElement {
        panels_fixture_inner(true)
    }

    #[test]
    fn formal_side_panels_keep_real_member_facts_and_no_file_index() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            PanelsFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("会话详情")?;
        app.press("会话详情")?;
        app.wait_for("text:成员 · 2")?;
        app.wait_for("text:职务未提供")?;
        app.press("会话文件")?;
        app.wait_for("text:会话文件汇总暂未开通。")?;
        assert!(!app.shows("下载会话文件"));
        app.press("关闭侧栏")?;
        app.wait_for("text:example-panel-row-1048")?;
        app.press("会话详情")?;
        app.press("连接设置")?;
        app.wait_for("关闭连接设置")?;
        Ok(())
    }

    #[test]
    fn english_host_history_preserves_source_text_and_distinguishes_failed_read()
    -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
            Root::of::<PanelsFixture>(),
            true,
        ))
        .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1180.), px(760.)))?;
        app.wait_for("text:Cross-chat search unavailable")?;
        assert!(app.press("text:Cross-chat search unavailable").is_err());
        // Like the pre-existing Chinese history test, wait for the actual
        // mounted header before attempting its physical Headless control.
        app.wait_for("Find chat history")?;
        app.press("Find chat history")?;
        app.wait_for("text:Enter keywords")?;
        app.type_text("text:Enter keywords", "needle")?;
        app.wait_for("text:needle 窗口外合成记录")?;
        app.clear("text:needle")?;
        app.type_text("text:Enter keywords", "nomatch")?;
        app.wait_for("text:No matching local chat records.")?;
        app.clear("text:nomatch")?;
        app.type_text("text:Enter keywords", "denied")?;
        app.wait_for("text:Member or conversation unavailable; read access is unconfirmed.")?;
        assert!(!app.shows("text:No matching local chat records."));
        Ok(())
    }

    #[test]
    fn formal_archive_search_distinguishes_failures_empty_and_late_keyword_results()
    -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            PanelsFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("查找聊天记录")?;
        app.press("查找聊天记录")?;
        // The panel can mount in a later render batch than the header press.
        app.wait_for("text:输入关键词")?;
        app.type_text("text:输入关键词", "needle")?;
        app.wait_for("text:查询命令:1:needle:true")?;
        app.wait_for("text:needle 窗口外合成记录")?;
        app.wait_for("text:不在当前显示范围内，暂不能定位。")?;
        app.clear("text:needle")?;
        app.type_text("text:输入关键词", "nomatch")?;
        app.wait_for("text:未找到匹配的本机聊天记录。")?;
        app.clear("text:nomatch")?;
        app.type_text("text:输入关键词", "denied")?;
        app.wait_for("text:当前成员或会话不可用，读取权限未确认。")?;
        assert!(!app.shows("text:未找到匹配的本机聊天记录。"));
        app.clear("text:denied")?;
        app.type_text("text:输入关键词", "readfail")?;
        app.wait_for("text:无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。")?;
        app.press("重试")?;
        app.wait_for("text:readfail 合成恢复")?;
        app.wait_for("text:合成重试:1")?;
        app.clear("text:readfail")?;
        app.type_text("text:输入关键词", "slow")?;
        app.wait_for("text:查询命令:6:slow:true")?;
        app.clear("text:slow")?;
        app.type_text("text:输入关键词", "new")?;
        app.wait_for("text:new 当前合成回复")?;
        app.wait_for("text:旧合成回复:1")?;
        app.wait_for("text:new 当前合成回复")?;
        assert!(!app.shows("text:slow 过时合成回复"));
        app.clear("text:new")?;
        app.type_text("text:输入关键词", "slow")?;
        app.wait_for("text:查询命令:8:slow:true")?;
        app.press("关闭侧栏")?;
        app.wait_for("text:旧合成回复:2")?;
        app.press("查找聊天记录")?;
        app.wait_for("text:输入关键词，查找本机已保存的聊天记录。")?;
        assert!(!app.shows("text:slow 过时合成回复"));
        Ok(())
    }

    #[test]
    fn formal_history_locates_only_a_loaded_stable_message() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            PanelsFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("查找聊天记录")?;
        app.press("查找聊天记录")?;
        app.wait_for("text:输入关键词")?;
        app.type_text("text:输入关键词", "needle")?;
        app.wait_for("text:needle 窗口外合成记录")?;
        // This result is real from the simulated authority but not in the
        // current displayed window. The UI must not claim a jump.
        assert!(app.press("text:needle 窗口外合成记录").is_err());
        app.press("text:needle 当前窗口合成记录")?;
        assert!(!app.shows("关闭侧栏"));
        app.wait_for("text:needle 当前窗口合成记录")?;
        Ok(())
    }

    #[component]
    fn ArchivePagingFixture() -> impl IntoElement {
        // This actor is test-only and owns an isolated synthetic archive with
        // the existing ephemeral test vault. All cursors come from the real
        // Archive::search implementation, never from a guessed position.
        let source = fixture();
        let direct = source.chat.direct.as_ref().unwrap().clone();
        let state = signal(source);
        let (commands, input) = async_channel::unbounded();
        let (updates, status) = async_channel::unbounded::<String>();
        std::thread::spawn(move || {
            let directory = tempfile::tempdir().expect("synthetic archive temp directory");
            let archive = Archive::isolated_ui_test_archive(
                directory.path(),
                "synthetic-pane-test-owner",
                direct.clone(),
            );
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("synthetic archive test runtime");
            runtime.block_on(async move {
                archive.restore().await.unwrap();
                for seq in 1..=52 {
                    archive
                        .record(Message {
                            id: direct.message_id(false, 2000 + seq),
                            mine: false,
                            text: format!("pager-{seq:03}"),
                            delivery: Delivery::Sent,
                            at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                        })
                        .await
                        .unwrap();
                }
                let mut first_pages = 0u32;
                let mut more_pages = 0u32;
                while let Ok(Ok(command)) = tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    input.recv(),
                )
                .await
                {
                    let Command::Chat(epoch, generation, Action::Search(query, reply)) = command
                    else {
                        continue;
                    };
                    if epoch != 7
                        || generation != 4
                        || !matches!(&query.target, search::Target::Peer(peer) if peer == &direct.peer)
                        || query.limit != 50
                        || query.text != "pager"
                    {
                        let _ = reply.send(Err("成员不可用".into()));
                        continue;
                    }
                    let append = query.before.is_some();
                    let result = archive
                        .search(None, query.text, query.before, query.limit)
                        .await
                        .map_err(|_| "读取未完成".to_owned());
                    if append {
                        more_pages += 1;
                    } else {
                        first_pages += 1;
                    }
                    let witness = match &result {
                        Ok(page) => format!(
                            "分页验证:首页{first_pages}:续页{more_pages}:{}:{}",
                            page.hits.len(),
                            page.next.is_some()
                        ),
                        Err(_) => "合成归档读取未完成".into(),
                    };
                    let _ = updates.send(witness).await;
                    // Simulate a rejected first continuation after the actual
                    // archive verified the supplied opaque cursor. Its
                    // successful payload is not delivered by this fixture.
                    let _ = if append && more_pages == 1 {
                        reply.send(Err("读取未完成".into()))
                    } else {
                        reply.send(result)
                    };
                }
            });
            // tempfile automatically removes this synthetic isolated archive.
        });
        let readback = signal(String::new());
        spawn(async move {
            while let Ok(witness) = status.recv().await {
                readback.set(witness);
            }
        });
        view()
            .flex_1()
            .child(formal_panel(
                state,
                commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
            .child(text(move || readback.get()))
    }

    fn reveal_panel_control(
        app: &mut nsh_testing::Headless,
        target: &str,
        down: bool,
    ) -> Result<(), String> {
        for _ in 0..24 {
            if app.shows(target) {
                return Ok(());
            }
            if let Err(boundary) = app.scroll(
                "id:collaboration-side-panel-scroll",
                px(if down { 520. } else { -520. }),
            ) {
                // Reaching the actual scroll extent is normal while an
                // asynchronous result is still replacing/appending a page.
                // The target remains mandatory; use the original bounded
                // Headless wait and preserve both errors if it never appears.
                return app
                    .wait_for(target)
                    .map_err(|error| format!("{target}: {boundary}; {error}"));
            }
        }
        app.wait_for(target)
    }

    #[test]
    fn formal_history_paging_preserves_failed_page_and_requeries_from_first() -> Result<(), String>
    {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ArchivePagingFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("查找聊天记录")?;
        app.press("查找聊天记录")?;
        app.wait_for("text:输入关键词")?;
        app.type_text("text:输入关键词", "pager")?;
        app.wait_for("text:分页验证:首页1:续页0:50:true")?;
        app.wait_for("text:pager-052")?;
        reveal_panel_control(&mut app, "加载更多", true)
            .map_err(|error| format!("首次续页按钮：{error}"))?;
        app.press("加载更多")?;
        app.wait_for("text:分页验证:首页1:续页1:2:false")?;
        reveal_panel_control(&mut app, "重试", false)
            .map_err(|error| format!("续页失败后重试按钮：{error}"))?;
        app.wait_for("text:读取未完成，请重试。")?;
        app.wait_for("text:显示上次读取的数据 · 可能不是最新")?;
        app.wait_for("text:pager-052")?;
        assert!(!app.shows("text:未找到匹配的本机聊天记录。"));
        app.press("重试")?;
        app.wait_for("text:分页验证:首页2:续页1:50:true")?;
        reveal_panel_control(&mut app, "加载更多", true)
            .map_err(|error| format!("重新查询首页后的续页按钮：{error}"))?;
        app.press("加载更多")?;
        app.wait_for("text:分页验证:首页2:续页2:2:false")?;
        reveal_panel_control(&mut app, "text:pager-001", true)
            .map_err(|error| format!("续页最后一条：{error}"))?;
        app.wait_for("text:pager-001")?;
        app.wait_for("text:pager-002")?;
        assert!(!app.shows("加载更多"));
        Ok(())
    }

    #[cfg(feature = "experimental-enterprise-files")]
    struct SeededFileIndex {
        directory: tempfile::TempDir,
        archive: Archive,
        direct: Direct,
    }

    // The two new Headless tests must start only after their isolated
    // encrypted receipt fixture is ready, particularly on Windows. Keep
    // the existing 5s real UI waits and exact 52+4 receipt dataset; fixture
    // disk setup isn't an actual UI read. Serialize only these new tests.
    #[cfg(feature = "experimental-enterprise-files")]
    static FILE_INDEX_TEST_GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    #[cfg(feature = "experimental-enterprise-files")]
    static FILE_INDEX_SEED: std::sync::Mutex<Option<SeededFileIndex>> = std::sync::Mutex::new(None);

    #[cfg(feature = "experimental-enterprise-files")]
    struct FileIndexTestActor {
        commands: async_channel::Sender<Command>,
        done: std::sync::mpsc::Receiver<()>,
        worker: std::thread::JoinHandle<()>,
    }

    #[cfg(feature = "experimental-enterprise-files")]
    static FILE_INDEX_ACTOR: std::sync::Mutex<Option<FileIndexTestActor>> =
        std::sync::Mutex::new(None);

    #[cfg(feature = "experimental-enterprise-files")]
    struct FileIndexTestGuard {
        _exclusive: std::sync::MutexGuard<'static, ()>,
    }

    #[cfg(feature = "experimental-enterprise-files")]
    impl Drop for FileIndexTestGuard {
        fn drop(&mut self) {
            // The test's Headless instance drops before this guard. Close the
            // fixture channel explicitly, even when a UI assertion fails, and
            // bound cleanup independently of the original 5s UI assertions.
            let actor = FILE_INDEX_ACTOR.lock().expect("isolated actor slot").take();
            if let Some(actor) = actor {
                actor.commands.close();
                match actor.done.recv_timeout(std::time::Duration::from_secs(5)) {
                    Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        let joined = actor.worker.join();
                        if !std::thread::panicking() {
                            joined.expect("isolated file index actor panicked");
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        eprintln!("isolated file index fixture cleanup exceeded 5s");
                        if !std::thread::panicking() {
                            panic!("isolated file index fixture did not stop");
                        }
                    }
                }
            }
            // Covers an engine start error before the component takes its seed.
            drop(FILE_INDEX_SEED.lock().expect("isolated seed slot").take());
        }
    }

    #[cfg(feature = "experimental-enterprise-files")]
    fn prepare_file_index_fixture() -> FileIndexTestGuard {
        use surreal_ck_peer_transport::transfer::TransferReceipt;
        let guard = FILE_INDEX_TEST_GATE
            .lock()
            .expect("isolated file test gate");
        let directory = tempfile::tempdir().expect("isolated confirmed file archive");
        let direct = Direct::new(
            "example-workspace",
            "example-local",
            "example-peer",
            "example-invite",
        )
        .unwrap();
        let other = Direct::new(
            "example-workspace",
            "example-local",
            "example-other",
            "example-other-invite",
        )
        .unwrap();
        let archive = Archive::isolated_ui_test_archive(
            directory.path(),
            "synthetic-file-ui-owner",
            direct.clone(),
        );
        let second = archive.isolated_ui_file_peer("synthetic-file-ui-owner", other);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("isolated index seed runtime");
        runtime.block_on(async {
            archive.restore().await.unwrap();
            second.restore().await.unwrap();
            let mut current = Vec::new();
            let mut outside = Vec::new();
            for seq in 1..=52 {
                let rows = if seq % 2 == 0 {
                    &mut current
                } else {
                    &mut outside
                };
                rows.push(TransferReceipt {
                    id: format!("{seq:032x}"),
                    name: format!("pager-{seq:03}.PDF"),
                    size: 32000 + seq,
                    sent: seq % 2 == 0,
                    at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                });
            }
            for (seq, name) in [
                (60, "currentonly.pdf"),
                (61, "otheronly.pdf"),
                (62, "slow-proof.pdf"),
                (63, "new-proof.png"),
            ] {
                let rows = if seq == 61 {
                    &mut outside
                } else {
                    &mut current
                };
                rows.push(TransferReceipt {
                    id: format!("{seq:032x}"),
                    name: name.into(),
                    size: 31,
                    sent: true,
                    at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq),
                });
            }
            assert_eq!(current.len(), 29);
            assert_eq!(outside.len(), 27);
            archive.index(current).await.unwrap();
            second.index(outside).await.unwrap();
        });
        let mut seed = FILE_INDEX_SEED.lock().expect("prepared isolated index");
        assert!(seed.is_none());
        *seed = Some(SeededFileIndex {
            directory,
            archive,
            direct,
        });
        FileIndexTestGuard { _exclusive: guard }
    }

    #[cfg(feature = "experimental-enterprise-files")]
    #[component]
    fn ConfirmedIndexHeadlessFixture() -> impl IntoElement {
        // Local encrypted receipt fixture; no network and no actual transfer.
        // The controller receives pages from the real index collecting code.
        let state = signal(file_index_fixture_source());
        let on_side = signal(false);
        let (commands, input) = async_channel::unbounded();
        let (events, witness) = async_channel::unbounded::<String>();
        let seed = FILE_INDEX_SEED
            .lock()
            .expect("prepared isolated index")
            .take()
            .expect("seeded index must be ready before opening Headless UI");
        let (done, completion) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let started = std::time::Instant::now();
            let SeededFileIndex {
                directory,
                archive,
                direct,
            } = seed;
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("isolated index read runtime");
            runtime.block_on(async move {
                let mut failed_more = false;
                // Keep the isolated receiver alive for the lifetime of the
                // actual test, not an arbitrary elapsed idle interval while
                // Headless scrolls. A non-file command is a fixture error, not
                // a silent channel shutdown.
                loop {
                    let command = match input.recv().await {
                        Ok(command) => command,
                        Err(_) => {
                            eprintln!(
                                "isolated file index fixture channel closed at {}ms",
                                started.elapsed().as_millis()
                            );
                            break;
                        }
                    };
                    let Command::Chat(epoch, generation, Action::Files(query, reply)) = command
                    else {
                        panic!("unexpected command in isolated file index fixture");
                    };
                    let key = query.text.clone();
                    let range = if query.conversation.is_some() {
                        "会话"
                    } else {
                        "工作区"
                    };
                    let append = query.before.is_some();
                    eprintln!(
                        "isolated file index command at {}ms: {range}:{key}:{append}",
                        started.elapsed().as_millis()
                    );
                    if epoch != 7
                        || generation != 4
                        || query.limit != 50
                        || query
                            .conversation
                            .as_ref()
                            .is_some_and(|id| id != &direct.conversation)
                    {
                        let _ = reply.send(Err("成员不可用".into()));
                        continue;
                    }
                    if key == "denied" {
                        let _ = events
                            .send(format!("索引回执:{range}:{key}:{append}:拒绝"))
                            .await;
                        let _ = reply.send(Err(
                            "文件索引不可访问，请检查会话权限或解锁系统密钥库".into()
                        ));
                        continue;
                    }
                    let result = archive
                        .isolated_ui_file_page(
                            "synthetic-file-ui-owner",
                            "example-local",
                            "example-workspace",
                            vec!["example-peer".into(), "example-other".into()],
                            query,
                        )
                        .map_err(|_| "无法读取文件索引，请重新查询。原文件已保留。".to_owned());
                    let marker = match &result {
                        Ok(page) => format!(
                            "索引回执:{range}:{key}:{append}:{}:{}",
                            page.rows.len(),
                            page.next.is_some()
                        ),
                        Err(_) => "索引夹具读取失败".into(),
                    };
                    let _ = events.send(marker).await;
                    if key == "slow" {
                        let events = events.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                            let _ = reply.send(result);
                            let _ = events.send("旧查询已回".into()).await;
                        });
                    } else if append && !failed_more {
                        failed_more = true;
                        let _ =
                            reply.send(Err("无法读取文件索引，请重新查询。原文件已保留。".into()));
                    } else {
                        let _ = reply.send(result);
                    }
                }
            });
            drop(runtime);
            drop(directory);
            let _ = done.send(());
        });
        let mut actor = FILE_INDEX_ACTOR.lock().expect("isolated actor slot");
        assert!(actor.is_none());
        *actor = Some(FileIndexTestActor {
            commands: commands.clone(),
            done: completion,
            worker,
        });
        drop(actor);
        let receipt = signal(String::new());
        let late = signal(false);
        spawn(async move {
            while let Ok(message) = witness.recv().await {
                if message == "旧查询已回" {
                    late.set(true);
                } else {
                    receipt.set(message);
                }
            }
        });
        let home = commands.clone();
        view()
            .flex_1()
            .child(
                nsh_base::button()
                    .accessibility_label("切换到会话夹具")
                    .on_press(move || on_side.set(true))
                    .child(text("切换到会话夹具")),
            )
            .child(text(move || receipt.get()))
            .child(text(move || if late.get() { "旧查询已回" } else { "" }))
            .child(
                when(
                    move || on_side.get(),
                    move || {
                        formal_panel_with_index(
                            state,
                            commands.clone(),
                            signal(false),
                            || true,
                            || true,
                            |_| {},
                            || {},
                        )
                    },
                )
                .otherwise(move || {
                    file_screen::formal_panel_with_index(
                        state,
                        signal(false),
                        || true,
                        move |page| {
                            if page == Page::Messages {
                                on_side.set(true)
                            }
                        },
                        |_| crate::collaboration_files::model::TransferState::NoChannel,
                        home.clone(),
                    )
                }),
            )
    }

    #[cfg(feature = "experimental-enterprise-files")]
    fn reveal_file_control(
        app: &mut nsh_testing::Headless,
        target: &str,
        down: bool,
    ) -> Result<(), String> {
        for _ in 0..24 {
            if app.shows(target) {
                return Ok(());
            }
            if let Err(boundary) = app.scroll(
                "id:confirmed-file-index-scroll",
                px(if down { 520. } else { -520. }),
            ) {
                return app
                    .wait_for(target)
                    .map_err(|error| format!("{target}: {boundary}; {error}"));
            }
        }
        app.wait_for(target)
    }

    // Headless::type_text appends, just as a keyboard does. Clear uses the
    // existing native edit event rather than changing a query signal directly.
    #[cfg(feature = "experimental-enterprise-files")]
    fn replace_file_query(app: &mut nsh_testing::Headless, text: &str) -> Result<(), String> {
        app.clear("id:confirmed-file-search")?;
        app.type_text("id:confirmed-file-search", text)
    }

    #[cfg(feature = "experimental-enterprise-files")]
    #[test]
    fn confirmed_file_index_real_paging_failure_and_late_filter() -> Result<(), String> {
        use nsh_engine::Root;
        let _seed_guard = prepare_file_index_fixture();
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ConfirmedIndexHeadlessFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:索引回执:工作区::false:50:true")?;
        app.wait_for("text:new-proof.png")?;
        assert!(!app.shows("下载文件"));
        assert!(!app.shows("预览文件"));
        replace_file_query(&mut app, "pager")?;
        app.wait_for("text:索引回执:工作区:pager:false:50:true")?;
        reveal_file_control(&mut app, "加载更多文件记录", true)?;
        app.press("加载更多文件记录")?;
        app.wait_for("text:索引回执:工作区:pager:true:2:false")?;
        reveal_file_control(&mut app, "重新查询文件记录", true)?;
        reveal_file_control(&mut app, "text:已保留上次成功记录 · 可能不是最新", false)?;
        assert!(!app.shows("text:没有匹配的文件传输"));
        app.wait_for("text:pager-052.PDF")?;
        reveal_file_control(&mut app, "重新查询文件记录", true)?;
        app.press("重新查询文件记录")?;
        app.wait_for("text:索引回执:工作区:pager:false:50:true")?;
        reveal_file_control(&mut app, "加载更多文件记录", true)?;
        app.press("加载更多文件记录")?;
        app.wait_for("text:索引回执:工作区:pager:true:2:false")?;
        reveal_file_control(&mut app, "text:pager-001.PDF", true)?;
        app.wait_for("text:pager-001.PDF")?;
        assert!(!app.shows("加载更多文件记录"));
        reveal_file_control(&mut app, "id:confirmed-file-search", false)?;
        replace_file_query(&mut app, "nomatch")?;
        app.wait_for("text:索引回执:工作区:nomatch:false:0:false")?;
        app.wait_for("text:没有匹配的文件传输")?;
        replace_file_query(&mut app, "denied")?;
        app.wait_for("text:索引回执:工作区:denied:false:拒绝")?;
        app.wait_for("text:文件索引不可访问，请检查会话权限或解锁系统密钥库")?;
        assert!(!app.shows("text:没有匹配的文件传输"));
        replace_file_query(&mut app, "slow")?;
        app.wait_for("text:索引回执:工作区:slow:false:1:false")?;
        replace_file_query(&mut app, "new")?;
        app.wait_for("text:索引回执:工作区:new:false:1:false")?;
        app.wait_for("text:new-proof.png")?;
        app.wait_for("text:旧查询已回")?;
        assert!(!app.shows("text:slow-proof.pdf"));
        Ok(())
    }

    #[cfg(feature = "experimental-enterprise-files")]
    #[test]
    fn confirmed_file_sidebar_reuses_only_current_conversation() -> Result<(), String> {
        use nsh_engine::Root;
        let _seed_guard = prepare_file_index_fixture();
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ConfirmedIndexHeadlessFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:索引回执:工作区::false:50:true")?;
        app.press("切换到会话夹具")?;
        app.wait_for("会话详情")?;
        app.press("会话详情")?;
        app.wait_for("会话文件")?;
        app.press("会话文件")?;
        app.wait_for("text:索引回执:会话::false:29:false")?;
        app.wait_for("text:new-proof.png")?;
        replace_file_query(&mut app, "otheronly")?;
        app.wait_for("text:索引回执:会话:otheronly:false:0:false")?;
        app.wait_for("text:没有匹配的文件传输")?;
        replace_file_query(&mut app, "currentonly")?;
        app.wait_for("text:索引回执:会话:currentonly:false:1:false")?;
        app.wait_for("text:currentonly.pdf")?;
        assert!(!app.shows("text:otheronly.pdf"));
        assert!(!app.shows("下载会话文件"));
        assert!(!app.shows("预览会话文件"));
        app.press("关闭侧栏")?;
        assert!(!app.shows("text:currentonly.pdf"));
        Ok(())
    }

    #[component]
    fn NewMemberDialogFixture() -> impl IntoElement {
        let state = signal(member_fixture_source(true));
        let (commands, events) = async_channel::unbounded();
        let receipt = signal(String::new());
        spawn(async move {
            while let Ok(command) = events.recv().await {
                if let Command::Chat(epoch, generation, Action::Invite(id)) = command {
                    receipt.set(format!("邀请命令:{epoch}:{generation}:{id}"));
                }
            }
        });
        view()
            .flex_1()
            .child(formal_panel(
                state,
                commands,
                signal(false),
                || true,
                |_| {},
                || {},
            ))
            .child(text(move || receipt.get()))
    }

    #[test]
    fn connection_settings_open_and_close_at_phone_widths() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            NewMemberDialogFixture,
        >()))
        .map_err(|error| error.to_string())?;
        for width in [360., 390.] {
            app.set_viewport(Size::new(px(width), px(800.)))?;
            app.wait_for("新建会话")?;
            app.press("新建会话")?;
            app.wait_for("连接设置")?;
            app.press("连接设置")?;
            app.wait_for("关闭连接设置")?;
            assert!(!app.shows("id:member-dialog-search"));
            app.press("关闭连接设置")?;
            app.wait_for("新建会话")?;
        }
        Ok(())
    }

    fn check_connection_settings_copy(
        mut app: nsh_testing::Headless,
        file_note: &str,
    ) -> Result<(), String> {
        for (width, height) in [(1440., 900.), (1024., 768.), (360., 800.), (390., 800.)] {
            app.set_viewport(Size::new(px(width), px(height)))?;
            app.wait_for("text:跨会话历史搜索未开通")?;
            app.wait_for("text:尚未连接会话。点击 + 连接成员或进入连接设置。")?;
            app.press("新建会话")?;
            app.wait_for("连接设置")?;
            app.press("连接设置")?;
            app.wait_for("id:team-chat-scroll")?;
            app.wait_for("启用多会话与在线群聊（文字）")?;
            app.wait_for("text:已连接的单聊可在会话中搜索本机历史；跨会话历史搜索尚未开通。")?;
            app.wait_for(file_note)?;
            assert!(!app.shows("text:多会话、群聊、置顶、免打扰、历史搜索和文件汇总暂未开通。"));
            assert!(!app.shows("id:member-dialog-search"));
            app.press("关闭连接设置")?;
            app.wait_for("新建会话")?;
            assert!(!app.shows("id:team-chat-scroll"));
        }
        Ok(())
    }

    #[test]
    fn formal_activity_connection_settings_copy_without_index_enabled() -> Result<(), String> {
        use nsh_engine::Root;
        let app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            NewMemberDialogFixture,
        >()))
        .map_err(|error| error.to_string())?;
        check_connection_settings_copy(app, "text:文件汇总已支持本机确认记录，当前客户端未启用。")
    }

    #[cfg(feature = "experimental-enterprise-files")]
    #[component]
    fn ConnectionSettingsWithIndexFixture() -> impl IntoElement {
        let state = signal(member_fixture_source(true));
        let (commands, events) = async_channel::unbounded();
        spawn(async move {
            assert!(
                events.recv().await.is_err(),
                "Opening or closing connection settings must not dispatch commands"
            );
        });
        formal_panel_with_index(
            state,
            commands,
            signal(false),
            || true,
            || true,
            |_| {},
            || {},
        )
    }

    #[cfg(feature = "experimental-enterprise-files")]
    #[test]
    fn formal_activity_connection_settings_copy_with_index_enabled() -> Result<(), String> {
        use nsh_engine::Root;
        let app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ConnectionSettingsWithIndexFixture,
        >()))
        .map_err(|error| error.to_string())?;
        check_connection_settings_copy(
            app,
            "text:文件汇总仅列出启用后本机确认完成的收发记录；单个文件打开、下载与群文件尚未开通。",
        )
    }

    #[test]
    fn formal_new_member_dialog_searches_authorized_members_without_faking_a_conversation()
    -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            NewMemberDialogFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("新建会话")?;
        app.press("新建会话")?;
        app.wait_for("id:member-dialog-search")?;
        app.wait_for("text:连接设置 / 收到的邀请")?;
        app.press("连接设置")?;
        app.wait_for("关闭连接设置")?;
        assert!(!app.shows("id:member-dialog-search"));
        app.press("关闭连接设置")?;
        app.wait_for("新建会话")?;
        app.press("新建会话")?;
        app.wait_for("id:member-dialog-search")?;
        app.type_text("id:member-dialog-search", "member-8@example.invalid")?;
        app.wait_for("text:待加入 · 不可邀请")?;
        let _ = app.press("顾念 · member-8@example.invalid");
        assert!(!app.shows("text:邀请命令:7:4:example-member-8"));
        app.clear("id:member-dialog-search")?;
        app.type_text("id:member-dialog-search", "member-3@example.invalid")?;
        app.wait_for("text:没有匹配的成员")?;
        assert!(!app.shows("text:陆远"));
        app.clear("id:member-dialog-search")?;
        app.type_text("id:member-dialog-search", "no-match")?;
        app.wait_for("text:没有匹配的成员")?;
        // Escape must close even when the native text input still has focus.
        // Reopening starts a fresh query and retains the real invite path.
        app.press_key("escape")?;
        app.wait_for("新建会话")?;
        assert!(!app.shows("id:member-dialog-search"));
        app.press("新建会话")?;
        app.wait_for("id:member-dialog-search")?;
        app.type_text("id:member-dialog-search", "member-1@example.invalid")?;
        app.wait_for("text:陈宇")?;
        app.press("陈宇 · member-1@example.invalid")?;
        app.wait_for("text:邀请命令:7:4:example-member-1")?;
        app.wait_for("关闭连接设置")?;
        assert!(!app.shows("id:member-dialog-search"));
        Ok(())
    }
}
