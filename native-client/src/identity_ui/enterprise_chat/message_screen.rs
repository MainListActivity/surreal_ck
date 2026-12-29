//! Presentation adapter for the existing, verified direct-chat state.
use super::*;
use crate::collaboration_message::{self as screen, model as vm};
use crate::first_screen::Page;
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

fn project(state: &IdentityViewState, mount: &Mount) -> vm::ScreenData {
    let chat = &state.chat;
    let account = vm::Person {
        id: mount.member.clone(),
        name: state
            .directory
            .members
            .iter()
            .find(|member| member.id == mount.member)
            .map_or_else(|| "当前账号".to_owned(), |member| member.name.clone()),
        picture: None,
    };
    let mut conversations = Vec::new();
    // The only presently available list is the verified bound direct conversation.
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
                time_label: row.time_label(),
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
            time_label: messages
                .last()
                .map_or_else(String::new, |row| row.time_label.clone()),
            unread: None,
            pinned: None,
            muted: None,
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
        query: String::new(),
        filter: vm::Filter::All,
        expanded_composer: false,
        notice: if !mount.can_chat {
            Some("当前工作区暂不可用。".into())
        } else if !chat.status.is_empty() {
            Some(chat.status.clone())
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


pub(in crate::identity_ui) fn formal_panel(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    stop_tools: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    let setup_open = signal(false);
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
    view()
        .flex_1()
        .min_h(px(0.))
        .child(each(
            move || Mount::current(&state.get()).into_iter().collect::<Vec<_>>(),
            |mount: &Mount| mount.clone(),
            move |mount, _| {
                let key = mount.get_untracked();
                let data = signal(project(&state.get_untracked(), &key));
                let key_update = key.clone();
                effect(move || {
                    let snapshot = state.get();
                    if Mount::current(&snapshot).as_ref() != Some(&key_update) {
                        return;
                    }
                    let mut projected = project(&snapshot, &key_update);
                    let previous = data.get_untracked();
                    // Presentation-only preferences live in this mount, never in the
                    // account/storage backend and never survive scope changes.
                    projected.mobile_thread = previous.mobile_thread;
                    projected.expanded_composer = previous.expanded_composer;
                    if projected != previous {
                        data.set(projected);
                    }
                });
                let commands = commands.clone();
                let send = Rc::new(move |intent: vm::ScopedIntent| {
                    let snapshot = state.get_untracked();
                    if !key.accepts(&snapshot, &intent) {
                        return;
                    }
                    let unavailable = || data.update(|d| d.notice = Some("暂未开通".into()));
                    match intent.action {
                        vm::Intent::OpenConversation(id) if key.owns(&id) => {
                            data.update(|d| d.mobile_thread = true);
                        }
                        vm::Intent::BackToList => data.update(|d| d.mobile_thread = false),
                        vm::Intent::ChangeDraft { conversation, text }
                            if key.owns(&conversation) =>
                        {
                            state.update(|s| s.chat.draft = text);
                        }
                        vm::Intent::SubmitDraft { conversation } if key.owns(&conversation) => {
                            submit_message(state, &commands, None);
                        }
                        vm::Intent::RetryMessage { conversation, id }
                            if key.owns(&conversation) =>
                        {
                            if let Some(index) = target_for_retry(&snapshot.chat, &id) {
                                submit_message(state, &commands, Some(index));
                            }
                        }
                        vm::Intent::ToggleComposer => {
                            data.update(|d| d.expanded_composer = !d.expanded_composer)
                        }
                        vm::Intent::OpenTool(vm::Tool::NewConversation | vm::Tool::Details) => {
                            setup_open.set(true)
                        }
                        vm::Intent::OpenTool(vm::Tool::Meetings) => navigate(Page::Meeting),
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
                        vm::Intent::SelectFilter(vm::Filter::All) => {}
                        vm::Intent::DismissNotice => data.update(|d| d.notice = None),
                        // No fabricated unread, groups, search hits, files, AI or delivery state.
                        vm::Intent::OpenTool(_)
                        | vm::Intent::Search(_)
                        | vm::Intent::SelectFilter(_)
                        | vm::Intent::RetryRead(_)
                        | vm::Intent::OpenAttachment { .. } => unavailable(),
                        _ => {}
                    }
                });
                screen::screen(
                    screen::Presentation::new(data, send, no_asset)
                        .with_history_cap(compact_history_cap),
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
                    .child(text("正在读取工作区会话…"))
            },
        ))
        .child(when(
            move || visible() && setup_open.get() && Mount::current(&state.get()).is_some(),
            move || {
                nsh_base::dialog()
                    .on_cancel(move || setup_open.set(false))
                    .child(
                        scroll()
                            .test_id("team-chat-scroll")
                            .keyboard_taps(KeyboardTaps::Handled)
                            .max_h(
                                || px((window().height.0 - keyboard_height().0 - 100.).max(140.)),
                            )
                            .child(panel(state, setup_commands.clone(), stop_tools))
                            .child(ui::note(|| {
                                "多会话、群聊、置顶、免打扰、历史搜索和文件汇总暂未开通。"
                                    .to_owned()
                            }))
                            .child(ui::secondary(
                                "关闭连接设置",
                                || false,
                                move || setup_open.set(false),
                            )),
                    )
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
            |_| {},
            || {},
        ))
}

#[cfg(test)]
mod tests {
    use super::*;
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
        use nsh_engine::{EngineConfig, Root};
        let mut app = nsh_testing::Headless::start(EngineConfig::new(Root::of::<SendFixture>()))
            .map_err(|e| e.to_string())?;
        app.wait_for("发送消息")?;
        app.press("发送消息")?;
        app.wait_for("text:接收命令:1 true:合成回归 · 只提交一次")?;
        assert!(app.press("发送消息").is_err());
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
        use nsh_engine::{EngineConfig, Root};
        let mut app =
            nsh_testing::Headless::start(EngineConfig::new(Root::of::<ConnectionFixture>()))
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
}
