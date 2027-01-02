//! Explicit alternate text-only mode using the existing #1413 scoped handle.
//! Never replace a still-active legacy direct/file/media worker.
use super::super::parallel;
use super::*;
use std::collections::{BTreeMap, BTreeSet};
pub(super) mod group_controls;

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
mod isolated;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(super) use isolated::fixture as isolated_fixture;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    epoch: u64,
    generation: u64,
    workspace: String,
}

impl Key {
    fn current(state: &IdentityViewState) -> Option<Self> {
        (state.signed_in
            && state.phase == Phase::Ready
            && state.directory.can_chat
            && state.chat.phase == ChatPhase::Starting)
            .then(|| Self {
                epoch: state.epoch,
                generation: state.chat.generation,
                workspace: state.directory.selected_slug.clone().unwrap_or_default(),
            })
            .filter(|key| !key.workspace.is_empty())
    }

    fn scope(&self, local: &str) -> vm::ScreenScope {
        vm::ScreenScope {
            provenance: vm::Provenance::Live,
            account_id: local.to_owned(),
            workspace_id: self.workspace.clone(),
            generation: self.generation,
        }
    }
}

fn person(state: &IdentityViewState, id: &str) -> Option<vm::Person> {
    state
        .directory
        .chat_members
        .iter()
        .find(|m| m.id == id && !m.pending)
        .map(|m| vm::Person {
            id: m.id.clone(),
            name: m.name.clone(),
            picture: None,
        })
}

fn activity_values(
    activity: Option<&Activity>,
) -> (
    Option<u32>,
    Option<bool>,
    Option<bool>,
    Option<vm::MessageId>,
) {
    (
        activity.and_then(|a| u32::try_from(a.unread).ok()),
        activity.map(|a| a.pinned),
        activity.map(|a| a.muted),
        activity
            .and_then(|a| a.latest.as_ref())
            .map(|id| vm::MessageId::Stable(id.as_str().to_owned())),
    )
}

fn message_id(row: &Message) -> vm::MessageId {
    if row.id.as_str().starts_with("local:") {
        vm::MessageId::LocalPending(row.id.as_str().to_owned())
    } else {
        vm::MessageId::Stable(row.id.as_str().to_owned())
    }
}

fn message(row: &Message, sender: vm::Person, delivery: vm::Delivery) -> vm::Message {
    vm::Message {
        id: message_id(row),
        sender,
        sequence: None,
        time_label: String::new(),
        time_at: Some(row.at),
        day_label: String::new(),
        body: row.text.clone(),
        attachment: None,
        delivery,
        reactions: None,
    }
}

fn direct_delivery(row: &Message) -> vm::Delivery {
    if row.mine {
        match row.delivery {
            Delivery::Sending => vm::Delivery::Sending,
            Delivery::Sent => vm::Delivery::HandedToChannel,
            Delivery::Failed => vm::Delivery::Unknown,
        }
    } else if row.id.as_str().starts_with("local:") {
        vm::Delivery::ReceivedTransient
    } else {
        vm::Delivery::Received
    }
}

fn group_delivery(
    row: &parallel::GroupMessage,
    group: &parallel::Group,
    local: &str,
) -> vm::Delivery {
    if !row.row.mine {
        return vm::Delivery::Received;
    }
    match row.row.delivery {
        Delivery::Sending => vm::Delivery::Sending,
        Delivery::Sent
            if group
                .members
                .iter()
                .filter(|id| id.as_str() != local)
                .all(|id| row.confirmed.contains(id))
                && row.confirmed.len() + 1 == group.members.len() =>
        {
            vm::Delivery::GroupConfirmed
        }
        _ => vm::Delivery::GroupUnconfirmed,
    }
}

fn channel_confirmed(channel: &parallel::Channel) -> bool {
    // The old direct phase/lease can remain present during a real Recovering
    // update. Only a currently connected channel without that warning may
    // assert confirmation or enable a new group send.
    channel.connected && channel.status.is_empty()
}

fn group_peer_ready(snapshot: &parallel::Snapshot, member: &str) -> bool {
    member == snapshot.local
        || snapshot
            .directs
            .values()
            .any(|c| c.peer.as_deref() == Some(member) && channel_confirmed(c) && c.supports_group)
}

fn group_note(
    state: &IdentityViewState,
    snapshot: &parallel::Snapshot,
    group: &parallel::Group,
    english: bool,
) -> String {
    let missing = group
        .members
        .iter()
        .filter(|id| !group.joined.contains(*id) || !group_peer_ready(snapshot, id))
        .map(|id| {
            person(state, id).map_or_else(
                || crate::lang::known_for(english, "未确认成员").into(),
                |p| p.name,
            )
        })
        .collect::<Vec<_>>();
    if group.ready && missing.is_empty() {
        crate::lang::known_for(
            english,
            "你已连接所有成员，大家均已加入；其他成员之间能否互相连接尚未确认。",
        )
        .into()
    } else if missing.is_empty() {
        crate::lang::known_for(english, "群聊连接尚未就绪，暂时不能发送。").into()
    } else {
        if english {
            format!(
                "Not connected or joined: {}. Sending is unavailable.",
                missing.join(", ")
            )
        } else {
            format!("尚未连接或加入：{}。暂时不能发送。", missing.join("、"))
        }
    }
}

struct ProjectionOptions {
    pending: bool,
    authority_live: bool,
    english: bool,
}

fn project(
    state: &IdentityViewState,
    key: &Key,
    snapshot: &parallel::Snapshot,
    drafts: &BTreeMap<String, String>,
    previous: Option<&vm::ScreenData>,
    options: ProjectionOptions,
    error: Option<&str>,
) -> vm::ScreenData {
    let ProjectionOptions {
        pending,
        authority_live,
        english,
    } = options;
    let account = if Key::current(state).as_ref() == Some(key) {
        person(state, &snapshot.local)
    } else {
        None
    };
    let known = account.is_some();
    let account = account.unwrap_or(vm::Person {
        id: String::new(),
        name: crate::lang::known_for(english, "当前账号").into(),
        picture: None,
    });
    let mut entries = BTreeMap::new();
    if known {
        for channel in snapshot.directs.values() {
            let (Some(cid), Some(peer)) = (
                &channel.conversation,
                channel.peer.as_deref().and_then(|id| person(state, id)),
            ) else {
                continue;
            };
            if peer.id == account.id {
                continue;
            }
            let rows = channel
                .messages
                .iter()
                .map(|row| {
                    message(
                        row,
                        if row.mine {
                            account.clone()
                        } else {
                            peer.clone()
                        },
                        direct_delivery(row),
                    )
                })
                .collect::<Vec<_>>();
            let (unread, pinned, muted, latest_received) =
                activity_values(channel.activity.as_ref());
            let sending = channel
                .messages
                .iter()
                .any(|r| r.mine && r.delivery == Delivery::Sending);
            let draft = drafts.get(cid.as_str()).cloned().unwrap_or_default();
            entries.insert(
                cid.clone(),
                vm::Conversation {
                    id: cid.as_str().into(),
                    title: peer.name.clone(),
                    picture: None,
                    kind: vm::ConversationKind::Direct,
                    members: vec![account.clone(), peer],
                    member_count: Some(2),
                    summary: rows.last().map_or_else(String::new, |r| r.body.clone()),
                    time_label: String::new(),
                    time_at: rows.last().and_then(|r| r.time_at),
                    unread,
                    pinned,
                    muted,
                    latest_received,
                    activity_writable: authority_live
                        && channel_confirmed(channel)
                        && channel.activity.is_some(),
                    text_only: true,
                    draft_writable: authority_live,
                    connection_note: Some(if !authority_live {
                        crate::lang::known_for(english, "无法更新连接状态；以下为上次确认的记录。")
                            .into()
                    } else if channel_confirmed(channel) {
                        crate::lang::known_for(english, "已与对方连接；这里只显示本机连接情况。")
                            .to_owned()
                    } else if !channel.status.is_empty() {
                        if english {
                            format!(
                                "Not connected: {}. Member online status is unknown.",
                                crate::lang::display_status(true, &channel.status)
                            )
                        } else {
                            format!("尚未连接对方：{} 无法确认成员是否在线。", channel.status)
                        }
                    } else {
                        crate::lang::known_for(english, "尚未连接对方；无法确认成员是否在线。")
                            .to_owned()
                    }),
                    announcement: None,
                    messages: rows,
                    thread_phase: if authority_live && channel_confirmed(channel) {
                        vm::ReadPhase::Ready
                    } else {
                        vm::ReadPhase::Offline
                    },
                    can_compose: authority_live
                        && channel_confirmed(channel)
                        && !pending
                        && !sending
                        && draft.len() <= MAX_TEXT_BYTES,
                    draft,
                },
            );
        }
        for (cid, group) in &snapshot.groups {
            let members = group
                .members
                .iter()
                .filter_map(|id| person(state, id))
                .collect::<Vec<_>>();
            if members.len() != group.members.len()
                || !(3..=8).contains(&members.len())
                || !group.members.contains(&account.id)
            {
                continue;
            }
            let joined = group.joined.contains(&account.id);
            let ready = authority_live
                && group.ready
                && joined
                && group
                    .members
                    .iter()
                    .all(|id| group.joined.contains(id) && group_peer_ready(snapshot, id));
            let rows = if joined {
                group
                    .messages
                    .iter()
                    .filter_map(|row| {
                        let sender = person(state, &row.sender)?;
                        // Reject any discrepancy between sender and local ownership.
                        (row.row.mine == (sender.id == account.id)).then(|| {
                            message(&row.row, sender, group_delivery(row, group, &account.id))
                        })
                    })
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            let (unread, pinned, muted, latest_received) = activity_values(if joined {
                group.activity.as_ref()
            } else {
                None
            });
            let draft = drafts.get(cid.as_str()).cloned().unwrap_or_default();
            let sending = group
                .messages
                .iter()
                .any(|r| r.row.mine && r.row.delivery == Delivery::Sending);
            let names = members
                .iter()
                .filter(|m| m.id != account.id)
                .map(|m| m.name.as_str())
                .collect::<Vec<_>>()
                .join(if english { ", " } else { "、" });
            entries.insert(
                cid.clone(),
                vm::Conversation {
                    id: cid.as_str().into(),
                    title: format!("{} · {names}", crate::lang::known_for(english, "在线群聊")),
                    picture: None,
                    kind: vm::ConversationKind::Group,
                    member_count: Some(members.len()),
                    members,
                    summary: rows.last().map_or_else(
                        || {
                            if joined {
                                crate::lang::known_for(english, "在线群聊").into()
                            } else {
                                crate::lang::known_for(english, "等待加入群聊").into()
                            }
                        },
                        |r| r.body.clone(),
                    ),
                    time_label: String::new(),
                    time_at: rows.last().and_then(|r| r.time_at),
                    unread,
                    pinned,
                    muted,
                    latest_received,
                    activity_writable: authority_live && joined && group.activity.is_some(),
                    text_only: true,
                    draft_writable: authority_live,
                    connection_note: Some(if authority_live {
                        group_note(state, snapshot, group, english)
                    } else {
                        crate::lang::known_for(
                            english,
                            "无法更新群聊状态；以下为上次确认的记录，暂时不能发送。",
                        )
                        .into()
                    }),
                    announcement: None,
                    messages: rows,
                    thread_phase: if ready {
                        vm::ReadPhase::Ready
                    } else if joined {
                        vm::ReadPhase::Offline
                    } else {
                        vm::ReadPhase::Unavailable
                    },
                    can_compose: ready && !pending && !sending && draft.len() <= 8192,
                    draft,
                },
            );
        }
    }
    // The host's ordered() supplies authoritative pin/activity ordering. Include
    // real unconfirmed proposal/connection rows even when activity is unknown.
    let mut conversations = snapshot
        .ordered()
        .into_iter()
        .filter_map(|id| entries.remove(&id))
        .collect::<Vec<_>>();
    conversations.extend(entries.into_values());
    let selected_id = previous
        .and_then(|d| d.selected_id.clone())
        .filter(|id| conversations.iter().any(|r| r.id == *id));
    let mobile_thread = selected_id.is_some() && previous.is_some_and(|d| d.mobile_thread);
    vm::ScreenData {
        scope: key.scope(&account.id),
        account,
        conversations,
        selected_id,
        mobile_thread,
        list_phase: if !authority_live || snapshot.error.is_some() || (!known && error.is_some()) {
            vm::ReadPhase::Failed
        } else if !known {
            vm::ReadPhase::Loading
        } else {
            vm::ReadPhase::Ready
        },
        parallel_mode: true,
        list_status: snapshot
            .error
            .as_deref()
            .map(|e| crate::lang::display_status(english, e)),
        query: String::new(),
        filter: previous.map_or(vm::Filter::All, |d| d.filter),
        expanded_composer: previous.is_some_and(|d| d.expanded_composer),
        notice: error.map(|e| crate::lang::display_status(english, e)),
    }
}

#[derive(Clone, Copy)]
pub(super) struct Controller {
    state: Signal<IdentityViewState>,
    owner: Owner,
    commands: Stored<async_channel::Sender<Command>>,
    key: Signal<Option<Key>>,
    handle: Stored<Option<Rc<parallel::Handle>>>,
    snapshot: Signal<parallel::Snapshot>,
    drafts: Signal<BTreeMap<String, String>>,
    pending: Signal<bool>,
    authority_live: Signal<bool>,
    confirmed_local: Signal<Option<String>>,
    initial_listen_requested: Signal<bool>,
    error: Signal<Option<String>>,
    settings: Signal<bool>,
    roster: Signal<BTreeSet<String>>,
    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    fixture_witness: bool,
}

impl Controller {
    pub(super) fn new(
        state: Signal<IdentityViewState>,
        commands: async_channel::Sender<Command>,
    ) -> Self {
        let this = Self {
            state,
            owner: Owner::current(),
            commands: stored(commands),
            key: signal(None),
            handle: stored(None),
            snapshot: signal_with(parallel::Snapshot::default(), SignalEquals::Never),
            drafts: signal(BTreeMap::new()),
            pending: signal(false),
            authority_live: signal(false),
            confirmed_local: signal(None),
            initial_listen_requested: signal(false),
            error: signal(None),
            settings: signal(false),
            roster: signal(BTreeSet::new()),
            #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
            fixture_witness: false,
        };
        effect(move || {
            if let Some(key) = this.key.get() {
                let current = state.get();
                if Key::current(&current).as_ref() != Some(&key) {
                    this.key.set(None);
                    this.handle.replace(None);
                    this.authority_live.set(false);
                    this.confirmed_local.set(None);
                    this.initial_listen_requested.set(false);
                    this.snapshot.set(parallel::Snapshot::default());
                    this.drafts.set(BTreeMap::new());
                    this.pending.set(false);
                    this.settings.set(false);
                    this.error.set(None);
                    this.roster.set(BTreeSet::new());
                } else if this.authority_live.get()
                    && this
                        .confirmed_local
                        .get()
                        .as_deref()
                        .is_some_and(|id| person(&current, id).is_none())
                {
                    // Directory membership may change before the actor emits
                    // another snapshot, without changing epoch or generation.
                    this.freeze_identity();
                }
            }
        });
        this
    }

    pub(super) fn active(self) -> bool {
        self.key
            .get()
            .as_ref()
            .is_some_and(|key| Key::current(&self.state.get()).as_ref() == Some(key))
    }

    pub(super) fn can_start(self) -> bool {
        let state = self.state.get();
        state.signed_in
            && state.phase == Phase::Ready
            && state.directory.can_chat
            && state.directory.selected_slug.is_some()
            && state.chat.phase == ChatPhase::Off
            && self.key.get().is_none()
    }

    fn current(self, expected: &Key) -> bool {
        self.key.get_untracked().as_ref() == Some(expected)
            && Key::current(&self.state.get_untracked()).as_ref() == Some(expected)
    }

    fn requests_blocked(self) -> bool {
        let local = self.snapshot.get().local;
        !self.authority_live.get()
            || self.pending.get()
            || local.is_empty()
            || self.confirmed_local.get().as_deref() != Some(local.as_str())
    }

    fn freeze_identity(self) {
        self.authority_live.set(false);
        self.handle.replace(None);
        self.pending.set(false);
        self.snapshot.set(parallel::Snapshot::default());
        self.drafts.set(BTreeMap::new());
        self.roster.set(BTreeSet::new());
        self.error
            .set(Some("并行会话成员身份无法确认，请停止并重新连接。".into()));
    }

    fn local(self, expected: &Key) -> Option<String> {
        if !self.current(expected) {
            return None;
        }
        let snapshot = self.snapshot.get_untracked();
        person(&self.state.get_untracked(), &snapshot.local).map(|p| p.id)
    }

    pub(super) fn start(self) -> bool {
        if !self.can_start() {
            return false;
        }
        let (action, handle) = parallel::connect();
        send_action(self.state, &self.commands.get(), action);
        let Some(key) = Key::current(&self.state.get_untracked()) else {
            return false;
        };
        let handle = Rc::new(handle);
        let mut updates = handle.updates.clone();
        self.handle.replace(Some(handle));
        self.authority_live.set(true);
        self.confirmed_local.set(None);
        self.initial_listen_requested.set(false);
        self.snapshot.set(parallel::Snapshot::default());
        self.key.set(Some(key.clone()));
        self.settings.set(true);
        let watched = key.clone();
        // The setup button disappears when the explicit mode is opened.
        // Keep the watch under the mounted controller rather than that
        // transient listener owner; the key still fences every update.
        self.owner.run(move || {
            spawn(async move {
                loop {
                    let snapshot = updates.borrow_and_update().clone();
                    if !self.current(&watched) || !self.authority_live.get_untracked() {
                        break;
                    }
                    let previous_local = self.confirmed_local.get_untracked().unwrap_or_default();
                    if !previous_local.is_empty()
                        && snapshot.local.is_empty()
                        && snapshot.directs.is_empty()
                        && snapshot.groups.is_empty()
                        && snapshot.error.is_none()
                    {
                        // serve() explicitly publishes default when stopping.
                        // Distinguish that clear from an unexpectedly lost watch.
                        self.snapshot.set(snapshot);
                        self.authority_live.set(false);
                        self.handle.replace(None);
                        self.pending.set(false);
                        self.drafts.set(BTreeMap::new());
                        self.roster.set(BTreeSet::new());
                        self.error
                            .set(Some("多会话状态已明确清空，等待连接停止确认。".into()));
                        break;
                    }
                    if (!previous_local.is_empty() && previous_local != snapshot.local)
                        || (!snapshot.local.is_empty()
                            && person(&self.state.get_untracked(), &snapshot.local).is_none())
                    {
                        // A watch result for an unverified member is not displayable.
                        self.freeze_identity();
                        break;
                    }
                    if !snapshot.local.is_empty() {
                        self.confirmed_local.set(Some(snapshot.local.clone()));
                    }
                    self.snapshot.set(snapshot);
                    if updates.changed().await.is_err() {
                        if self.current(&watched) && self.authority_live.get_untracked() {
                            // Keep the current scope's last-known rows but no
                            // longer assert any connection after the real watch
                            // closes. No synthetic empty list or successful send.
                            self.snapshot.update(|snapshot| {
                                snapshot.error =
                                    Some("无法更新多会话状态，请检查连接设置。".into());
                                for channel in snapshot.directs.values_mut() {
                                    channel.connected = false;
                                    channel.supports_group = false;
                                }
                                for group in snapshot.groups.values_mut() {
                                    group.ready = false;
                                }
                            });
                            self.pending.set(false);
                            self.authority_live.set(false);
                            self.handle.replace(None);
                        }
                        break;
                    }
                }
            });
        });
        self.request(key, parallel::Request::Listen { relay: false }, None);
        true
    }

    fn request(
        self,
        expected: Key,
        request: parallel::Request,
        submitted: Option<(String, String)>,
    ) {
        if !self.current(&expected)
            || !self.authority_live.get_untracked()
            || self.pending.get_untracked()
        {
            return;
        }
        let reported = self.snapshot.get_untracked().local;
        if reported.is_empty() {
            // Only the first Listen establishes the initial authenticated
            // local identity. It is never an exception to a later mismatch.
            if self.confirmed_local.get_untracked().is_some()
                || self.initial_listen_requested.get_untracked()
                || !matches!(&request, parallel::Request::Listen { .. })
            {
                return;
            }
            self.initial_listen_requested.set(true);
        } else if self.confirmed_local.get_untracked().as_deref() != Some(reported.as_str())
            || self.local(&expected).as_deref() != Some(reported.as_str())
        {
            self.freeze_identity();
            return;
        }
        let Some(handle) = self.handle.get() else {
            return;
        };
        self.pending.set(true);
        self.error.set(None);
        // A row, modal or button may be replaced after dispatch. The
        // request and actual acknowledgement belong to the mounted scope.
        self.owner.run(move || {
            spawn(async move {
                if !self.current(&expected) || !self.authority_live.get_untracked() {
                    return;
                }
                if let Some(id) = self.confirmed_local.get_untracked()
                    && self.local(&expected).as_deref() != Some(id.as_str())
                {
                    self.freeze_identity();
                    return;
                }
                let result = handle.request(request).await;
                if !self.current(&expected) || !self.authority_live.get_untracked() {
                    return;
                }
                if let Some(id) = self.confirmed_local.get_untracked()
                    && self.local(&expected).as_deref() != Some(id.as_str())
                {
                    self.freeze_identity();
                    return;
                }
                self.pending.set(false);
                match result {
                    Ok(parallel::Response::Queued(_)) => {
                        // Only the actual accepted text leaves its local draft;
                        // an ACK/receipt is still a separate watch update.
                        if let Some((cid, body)) = submitted {
                            self.drafts.update(|drafts| {
                                if drafts.get(&cid) == Some(&body) {
                                    drafts.remove(&cid);
                                }
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(error) => self.error.set(Some(error)),
                }
            });
        });
    }

    fn stop(self, key: &Key, stop_tools: impl Fn()) {
        if self.current(key) {
            stop_tools();
            send_action(self.state, &self.commands.get(), super::super::Action::Stop);
        }
    }

    fn cid(self, expected: &Key, id: &str) -> Option<ConversationId> {
        let local = self.local(expected)?;
        let snapshot = self.snapshot.get_untracked();
        let state = self.state.get_untracked();
        snapshot
            .directs
            .values()
            .find_map(|c| {
                let cid = c.conversation.as_ref()?;
                let peer = person(&state, c.peer.as_deref()?)?;
                (cid.as_str() == id && peer.id != local).then(|| cid.clone())
            })
            .or_else(|| {
                snapshot.groups.iter().find_map(|(cid, group)| {
                    (cid.as_str() == id
                        && group.members.contains(&local)
                        && group.members.iter().all(|id| person(&state, id).is_some()))
                    .then(|| cid.clone())
                })
            })
    }

    fn activity(self, key: &Key, cid: &ConversationId) -> Option<Activity> {
        if !self.authority_live.get_untracked() {
            return None;
        }
        let local = self.local(key)?;
        let snapshot = self.snapshot.get_untracked();
        snapshot
            .directs
            .values()
            .find(|c| channel_confirmed(c) && c.conversation.as_ref() == Some(cid))
            .and_then(|c| c.activity.clone())
            .or_else(|| {
                snapshot
                    .groups
                    .get(cid)
                    .filter(|g| g.joined.contains(&local))
                    .and_then(|g| g.activity.clone())
            })
    }

    fn mark_read(self, key: Key, cid: ConversationId, id: vm::MessageId) {
        let vm::MessageId::Stable(id) = id else {
            return;
        };
        let Some(activity) = self.activity(&key, &cid) else {
            return;
        };
        let Some(latest) = activity
            .latest
            .filter(|latest| latest.as_str() == id.as_str() && activity.unread > 0)
        else {
            return;
        };
        let snapshot = self.snapshot.get_untracked();
        let incoming = snapshot
            .directs
            .values()
            .filter(|c| c.conversation.as_ref() == Some(&cid))
            .any(|c| c.messages.iter().any(|row| !row.mine && row.id == latest))
            || snapshot.groups.get(&cid).is_some_and(|g| {
                g.messages
                    .iter()
                    .any(|row| !row.row.mine && row.row.id == latest)
            });
        if incoming {
            self.request(
                key,
                parallel::Request::Change(cid, Change::ReadThrough(latest)),
                None,
            );
        }
    }

    #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
    pub(super) fn screen(
        self,
        visible: impl Fn() -> bool + Copy + 'static,
        allow_submit: impl Fn() -> bool + Copy + 'static,
        navigate: impl Fn(Page) + Copy + 'static,
        account_open: Signal<bool>,
        stop_tools: impl Fn() + Copy + 'static,
    ) -> impl IntoElement {
        self.screen_with_groups(
            visible,
            allow_submit,
            navigate,
            account_open,
            stop_tools,
            None,
        )
    }
    pub(super) fn screen_with_groups(
        self,
        visible: impl Fn() -> bool + Copy + 'static,
        allow_submit: impl Fn() -> bool + Copy + 'static,
        navigate: impl Fn(Page) + Copy + 'static,
        account_open: Signal<bool>,
        stop_tools: impl Fn() + Copy + 'static,
        group_entry: Option<screen::GroupEntry>,
    ) -> impl IntoElement {
        view()
            .flex_1()
            .min_h(px(0.))
            .child(each(
                move || {
                    self.key
                        .get()
                        .into_iter()
                        .filter(|key| self.current(key))
                        .map(|key| {
                            let local = self.snapshot.get().local;
                            (key, local)
                        })
                        .collect::<Vec<_>>()
                },
                |item| item.clone(),
                move |item, _| {
                    let (key, _) = item.get_untracked();
                    self.message_mount(
                        key,
                        visible,
                        allow_submit,
                        navigate,
                        account_open,
                        group_entry.clone(),
                    )
                },
            ))
            .child(each(
                move || {
                    self.key
                        .get()
                        .filter(|key| self.current(key) && visible() && self.settings.get())
                        .into_iter()
                        .collect::<Vec<_>>()
                },
                |key| key.clone(),
                move |key, _| self.connection_settings(key.get_untracked(), stop_tools),
            ))
    }

    fn message_mount(
        self,
        key: Key,
        visible: impl Fn() -> bool + Copy + 'static,
        allow_submit: impl Fn() -> bool + Copy + 'static,
        navigate: impl Fn(Page) + Copy + 'static,
        account_open: Signal<bool>,
        group_entry: Option<screen::GroupEntry>,
    ) -> impl IntoElement {
        let data = signal(project(
            &self.state.get_untracked(),
            &key,
            &self.snapshot.get_untracked(),
            &self.drafts.get_untracked(),
            None,
            ProjectionOptions {
                pending: self.pending.get_untracked(),
                authority_live: self.authority_live.get_untracked(),
                english: crate::lang::english(),
            },
            self.error.get_untracked().as_deref(),
        ));
        let detail = signal(false);
        let menu = signal(None::<Menu>);
        #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
        if self.fixture_witness {
            effect(move || {
                let projected = data.get();
                let selected = projected.selected();
                eprintln!(
                    "chat-activity-fixture:projection={:?}:{:?}:{:?}:{:?}:{}:{:?}",
                    projected.filter,
                    projected.list_phase,
                    projected.unread_total(),
                    projected.badge_total(),
                    projected.visible().len(),
                    selected.map(|c| (c.kind, c.can_compose))
                );
                eprintln!("chat-activity-fixture:detail={}", detail.get());
            });
        }
        let tracking = key.clone();
        effect(move || {
            let state = self.state.get();
            let current = project(
                &state,
                &tracking,
                &self.snapshot.get(),
                &self.drafts.get(),
                Some(&data.get_untracked()),
                ProjectionOptions {
                    pending: self.pending.get(),
                    authority_live: self.authority_live.get(),
                    english: crate::lang::english(),
                },
                self.error.get().as_deref(),
            );
            if current != data.get_untracked() {
                data.set(current);
            }
            if !self.authority_live.get() {
                menu.set(None);
            }
            if !visible()
                || self.settings.get()
                || !allow_submit()
                || data.get().selected().is_none()
            {
                detail.set(false);
                menu.set(None);
            }
        });
        let mounted = key.clone();
        let dispatch = Rc::new(move |intent: vm::ScopedIntent| {
            let current = data.get_untracked();
            let connection_settings = matches!(
                &intent.action,
                vm::Intent::OpenTool(vm::Tool::NewConversation | vm::Tool::ParallelMode)
            );
            if !visible()
                || !self.current(&mounted)
                || current.scope != intent.scope
                || (!connection_settings
                    && self.local(&mounted).as_deref() != Some(current.scope.account_id.as_str()))
                || self.settings.get_untracked()
                || menu.get_untracked().is_some()
            {
                return;
            }
            match intent.action {
                vm::Intent::OpenConversation(id) if self.cid(&mounted, &id).is_some() => {
                    detail.set(false);
                    data.update(|data| {
                        data.selected_id = Some(id);
                        data.mobile_thread = true;
                    });
                }
                vm::Intent::BackToList => {
                    detail.set(false);
                    data.update(|data| data.mobile_thread = false);
                }
                vm::Intent::SelectFilter(filter) => data.update(|data| data.filter = filter),
                vm::Intent::ChangeDraft { conversation, text }
                    if current.selected_id.as_deref() == Some(conversation.as_str())
                        && allow_submit()
                        && self.authority_live.get_untracked()
                        && self.cid(&mounted, &conversation).is_some() =>
                {
                    self.drafts.update(|drafts| {
                        drafts.insert(conversation, text);
                    });
                }
                vm::Intent::SubmitDraft { conversation }
                    if allow_submit()
                        && lifecycle().name() == "active"
                        && current.selected_id.as_deref() == Some(conversation.as_str()) =>
                {
                    let Some(row) = current
                        .selected()
                        .filter(|row| row.can_compose && !row.draft.trim().is_empty())
                    else {
                        return;
                    };
                    let Some(cid) = self.cid(&mounted, &conversation) else {
                        return;
                    };
                    // Reproject from the latest authority immediately before dispatch.
                    let fresh = project(
                        &self.state.get_untracked(),
                        &mounted,
                        &self.snapshot.get_untracked(),
                        &self.drafts.get_untracked(),
                        Some(&current),
                        ProjectionOptions {
                            pending: self.pending.get_untracked(),
                            authority_live: self.authority_live.get_untracked(),
                            english: crate::lang::english(),
                        },
                        None,
                    );
                    if fresh
                        .selected()
                        .is_some_and(|c| c.can_compose && c.draft == row.draft)
                    {
                        self.request(
                            mounted.clone(),
                            parallel::Request::Send(cid, row.draft.clone()),
                            Some((conversation, row.draft.clone())),
                        );
                    }
                }
                vm::Intent::RetryMessage { conversation, id }
                    if allow_submit()
                        && lifecycle().name() == "active"
                        && current.selected_id.as_deref() == Some(conversation.as_str()) =>
                {
                    let Some(cid) = self.cid(&mounted, &conversation) else {
                        return;
                    };
                    let snapshot = self.snapshot.get_untracked();
                    // Explicitly verified direct-only retry. A group failure is
                    // never automatically or implicitly resent.
                    if let vm::MessageId::Stable(id) = id
                        && let Some(row) = snapshot
                            .directs
                            .values()
                            .filter(|c| {
                                channel_confirmed(c) && c.conversation.as_ref() == Some(&cid)
                            })
                            .flat_map(|c| &c.messages)
                            .find(|r| {
                                r.mine
                                    && r.delivery == Delivery::Failed
                                    && r.id.as_str() == id.as_str()
                            })
                    {
                        self.request(
                            mounted.clone(),
                            parallel::Request::Send(cid, row.text.clone()),
                            None,
                        );
                    }
                }
                vm::Intent::ReadThrough { conversation, id }
                    if allow_submit()
                        && lifecycle().name() == "active"
                        && !detail.get_untracked()
                        && current.selected_id.as_deref() == Some(conversation.as_str())
                        && (!crate::shell::narrow() || current.mobile_thread) =>
                {
                    if let Some(cid) = self.cid(&mounted, &conversation) {
                        self.mark_read(mounted.clone(), cid, id);
                    }
                }
                vm::Intent::OpenTool(vm::Tool::NewConversation | vm::Tool::ParallelMode) => {
                    self.settings.set(true)
                }
                vm::Intent::OpenTool(vm::Tool::Details) if current.selected().is_some() => {
                    detail.set(!detail.get_untracked())
                }
                vm::Intent::OpenTool(
                    tool @ (vm::Tool::Emoji | vm::Tool::Mention | vm::Tool::SendMode),
                ) if allow_submit() && current.selected().is_some_and(|c| c.can_compose) => {
                    menu.set(Some(match tool {
                        vm::Tool::Emoji => Menu::Faces,
                        vm::Tool::Mention => Menu::Mention,
                        _ => Menu::SendMode,
                    }));
                }
                vm::Intent::OpenTool(vm::Tool::Meetings) => navigate(Page::Meeting),
                vm::Intent::OpenTool(vm::Tool::Contacts) => navigate(Page::Members),
                vm::Intent::OpenTool(vm::Tool::Files) => navigate(Page::Files),
                vm::Intent::OpenTool(vm::Tool::Settings) => navigate(Page::Settings),
                vm::Intent::OpenTool(vm::Tool::Profile) => account_open.set(true),
                vm::Intent::ToggleComposer => {
                    data.update(|d| d.expanded_composer = !d.expanded_composer)
                }
                vm::Intent::DismissNotice => self.error.set(None),
                vm::Intent::OpenTool(
                    vm::Tool::Attach | vm::Tool::Picture | vm::Tool::Phone | vm::Tool::Video,
                ) => self.error.set(Some(
                    "并行模式仅文字；原文件收发与通话请使用原单聊连接。".into(),
                )),
                vm::Intent::OpenTool(vm::Tool::SearchHistory) => self.error.set(Some(
                    "并行会话历史搜索尚未接通，仅显示当前本机已授权记录。".into(),
                )),
                vm::Intent::OpenTool(_) => self
                    .error
                    .set(Some("该功能尚未在并行文字会话中开放。".into())),
                _ => {}
            }
        });
        let insert_key = key.clone();
        let can_insert = Rc::new(move |index: usize| {
            visible()
                && allow_submit()
                && self.current(&insert_key)
                && !self.settings.get_untracked()
                && menu.get() == Some(Menu::Faces)
                && data.get().selected().is_some_and(|c| {
                    c.can_compose
                        && menus::FACES.get(index).is_some_and(|face| {
                            c.draft.len().saturating_add(face.len())
                                <= if c.kind == vm::ConversationKind::Group {
                                    8192
                                } else {
                                    MAX_TEXT_BYTES
                                }
                        })
                })
        });
        let check = can_insert.clone();
        let insert = Rc::new(move |index| {
            if check(index)
                && let Some(cid) = data.get_untracked().selected_id
            {
                self.drafts
                    .update(|drafts| drafts.entry(cid).or_default().push_str(menus::FACES[index]));
                menu.set(None);
            }
        });
        let close = Rc::new(move || menu.set(None));
        let hooks = menus::Hooks {
            toolbar: element_ref(),
            menu,
            can_insert,
            insert,
            close,
        };
        let panel_key = key.clone();
        screen::screen_with_live_panel_slot(
            screen::Presentation::new(data, dispatch, no_asset)
                .with_group_entry(group_entry)
                .with_read_visibility(move || {
                    visible()
                        && allow_submit()
                        && !detail.get()
                        && !account_open.get()
                        && !self.settings.get()
                        && menu.get().is_none()
                })
                .with_history_cap(compact_history_cap)
                .with_input_menu_hooks(hooks),
            move || visible() && detail.get() && !self.settings.get(),
            move || {
                let captured = panel_key.clone();
                each(
                    move || data.get().selected_id.into_iter().collect::<Vec<_>>(),
                    |id| id.clone(),
                    move |id, _| {
                        let id = id.get_untracked();
                        let pane_data = signal(parallel_details(&data.get_untracked(), &id));
                        let retained = id.clone();
                        effect(move || pane_data.set(parallel_details(&data.get(), &retained)));
                        let dispatch_key = captured.clone();
                        let send = Rc::new(move |intent: pane::ScopedIntent| {
                            if !visible()
                                || !self.current(&dispatch_key)
                                || lifecycle().name() != "active"
                                || !allow_submit()
                                || menu.get_untracked().is_some()
                                || self.settings.get_untracked()
                                || !detail.get_untracked()
                                || !pane_data
                                    .get_untracked()
                                    .valid_for(&intent.scope, &intent.conversation_id)
                                || data.get_untracked().selected_id.as_deref()
                                    != Some(intent.conversation_id.as_str())
                            {
                                return;
                            }
                            match intent.action {
                                pane::Intent::Close => detail.set(false),
                                pane::Intent::OpenConnectionSettings => {
                                    detail.set(false);
                                    self.settings.set(true);
                                }
                                action @ (pane::Intent::Pin(_) | pane::Intent::Mute(_)) => {
                                    if let Some(cid) =
                                        self.cid(&dispatch_key, &intent.conversation_id)
                                        && let Some(activity) = self.activity(&dispatch_key, &cid)
                                    {
                                        let change = match action {
                                            pane::Intent::Pin(value)
                                                if activity.pinned != value =>
                                            {
                                                Change::Pin(value)
                                            }
                                            pane::Intent::Mute(value)
                                                if activity.muted != value =>
                                            {
                                                Change::Mute(value)
                                            }
                                            _ => return,
                                        };
                                        self.request(
                                            dispatch_key.clone(),
                                            parallel::Request::Change(cid, change),
                                            None,
                                        );
                                    }
                                }
                                _ => {}
                            }
                        });
                        crate::collaboration_panels::screen(
                            crate::collaboration_panels::Presentation::new(
                                pane_data, send, no_asset,
                            ),
                        )
                    },
                )
            },
        )
    }

    fn connection_settings(
        self,
        key: Key,
        stop_tools: impl Fn() + Copy + 'static,
    ) -> impl IntoElement {
        let add_direct = key.clone();
        let add_relay = key.clone();
        let close = key.clone();
        let lane_key = key.clone();
        let invite_key = key.clone();
        let group_key = key.clone();
        let create_key = key.clone();
        let ready_key = key.clone();
        let select_key = key.clone();
        let content = crate::locale_control_probe!("locale-legacy-scroll",scroll())
                .test_id("parallel-chat-scroll")
                .bg(rgb(0xffffff))
                .keyboard_taps(KeyboardTaps::Handled)
                .max_h(|| px((window().height.0 - keyboard_height().0 - 100.).max(140.)))
                .child(ui::card()
                    .child(ui::page_title("多会话 / 在线群聊 · 实验功能"))
                    .child(ui::note(|| crate::lang::known("所有成员要同时在线，离线期间收不到消息。每位成员都须与其他成员建立连接。多会话模式仅支持文字，暂不支持会话历史搜索、文件侧栏、群文件、附件或通话。原单聊仍支持本机历史搜索、文件收发及通话。").into()))
                    .child(ui::note(move || if let Some(me) = person(&self.state.get(), &self.snapshot.get().local) { if crate::lang::english(){format!("Current member: {}; online status unknown.",me.name)}else{format!("当前成员：{}；无法确认成员是否在线。",me.name)} } else { crate::lang::known("尚未确认当前成员身份，请先等待连接。").into() }))
                    .child(when(move || !self.authority_live.get(), || ui::note(|| crate::lang::known("无法更新连接状态，只能查看上次确认的记录。请退出多会话模式，确认停止后再启用。").into())))
                    .child(when(move || self.error.get().is_some() || self.snapshot.get().error.is_some(), move || ui::note(move || crate::lang::display_status(crate::lang::english(),&self.error.get().or_else(|| self.snapshot.get().error).unwrap_or_default()))))
                    .child(view().flex_row().flex_wrap().gap_2()
                        .child(ui::action("新增成员连接（直连）", move || self.requests_blocked() || self.snapshot.get().directs.len() >= 8, move || self.request(add_direct.clone(), parallel::Request::Listen { relay: false }, None)))
                        .child(ui::secondary("新增成员连接（中继）", move || self.requests_blocked() || self.snapshot.get().directs.len() >= 8, move || self.request(add_relay.clone(), parallel::Request::Listen { relay: true }, None))))
                    .child(ui::section_label("成员连接"))
                    .child(each(move || self.snapshot.get().directs.keys().copied().collect::<Vec<_>>(), |lane| *lane,
                        move |lane, _| {
                            let current = lane.get_untracked();
                            let close = lane_key.clone();
                            let invite = lane_key.clone();
                            crate::locale_control_probe!(if current == 1 { "locale-legacy-connected-first" } else if current == 2 { "locale-legacy-connected-second" } else { "locale-legacy-other-connection" },view()).gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                                .child(text(move || {
                                    let snapshot = self.snapshot.get();
                                    snapshot.directs.get(&current).map_or_else(|| crate::lang::known("连接已关闭").into(), |channel| {
                                        let name = channel.peer.as_deref().and_then(|id| person(&self.state.get(), id)).map_or_else(|| crate::lang::known("待连接成员").into(), |p| p.name);
                                        format!("{} {current} · {name} · {}",crate::lang::copy("连接","Connection"),crate::lang::known(if channel_confirmed(channel) {"已连接"}else{"尚未连接"}))
                                    })
                                }).font_weight(FontWeight::SEMIBOLD))
                                .child(ui::note(move || self.snapshot.get().directs.get(&current).map_or_else(String::new, |c|crate::lang::display_status(crate::lang::english(),&c.status))))
                                .child(when(move || self.snapshot.get().directs.get(&current).is_some_and(|c| c.listening) && !self.snapshot.get().local.is_empty(),
                                    move || {
                                        let own = invite.clone();
                                        view().gap_1().child(ui::note(|| crate::lang::known("邀请一位工作区成员；两次发送邀请至少间隔10秒。").into()))
                                            .child(each(move || {
                                                let s = self.snapshot.get();
                                                self.state.get().directory.chat_members.into_iter().filter(|m| !m.pending && m.id != s.local && !s.directs.values().any(|c| c.peer.as_ref() == Some(&m.id)))
                                                    .map(|m| (m.id, m.name)).collect::<Vec<_>>()
                                            }, |member| member.0.clone(), move |member, _| {
                                                let scope = own.clone();
                                                nsh_base::button().accessibility_label(move || Some(SharedString::from(if crate::lang::english() { format!("Invite {}", member.get().1) } else { format!("邀请{}", member.get().1) })))
                                                    .on_press(move || {
                                                        let (id, _) = member.get_untracked();
                                                        let snapshot = self.snapshot.get_untracked();
                                                        if !snapshot.local.is_empty() && id != snapshot.local && person(&self.state.get_untracked(), &id).is_some()
                                                            && snapshot.directs.get(&current).is_some_and(|c| c.listening)
                                                            && !snapshot.directs.values().any(|c| c.peer.as_ref() == Some(&id)) {
                                                            self.request(scope.clone(), parallel::Request::Invite(current, id), None);
                                                        }
                                                    }).disabled(move || self.requests_blocked())
                                                    .h(px(44.)).px_3().items_start().justify_center().rounded(px(8.)).bg(rgb(0xffffff))
                                                    .child(text(move || if crate::lang::english() { format!("Invite {}", member.get().1) } else { format!("邀请 {}", member.get().1) }))
                                            }))
                                    }))
                                .child(ui::secondary("关闭此连接", move || self.requests_blocked(), move || self.request(close.clone(), parallel::Request::Close(current), None)))
                        }))
                    .child(ui::section_label("收到的邀请"))
                    .child(each(move || {
                        let snapshot = self.snapshot.get();
                        let mut seen = BTreeSet::new();
                        let state = self.state.get();
                        snapshot.directs.iter().filter(|(_, c)| c.listening).flat_map(|(lane, c)| c.invitations.iter().map(move |(id, sender)| (*lane, id.clone(), sender.clone())))
                            .filter_map(|(lane, id, sender)| {
                                if !seen.insert(id.clone()) || sender == snapshot.local { return None; }
                                person(&state, &sender).map(|p| (lane, id, sender, p.name))
                            }).collect::<Vec<_>>()
                    }, |item| item.1.clone(), move |item, _| {
                        let accept = invite_key.clone();
                        let reject = invite_key.clone();
                        view().gap_2().child(text(move || if crate::lang::english() { format!("Invitation from {}", item.get().3) } else { format!("{} 的邀请", item.get().3) }))
                            .child(view().flex_row().gap_2()
                                .child(ui::action("接受邀请", move || self.requests_blocked(), move || {
                                    let (lane, id, sender, _) = item.get_untracked();
                                    let snapshot = self.snapshot.get_untracked();
                                    if person(&self.state.get_untracked(), &sender).is_some() && sender != snapshot.local
                                        && snapshot.directs.get(&lane).is_some_and(|c| c.listening && c.invitations.iter().any(|i| i.0 == id && i.1 == sender)) {
                                        self.request(accept.clone(), parallel::Request::Accept(lane, id), None);
                                    }
                                }))
                                .child(ui::secondary("拒绝邀请", move || self.requests_blocked(), move || {
                                    let (lane, id, sender, _) = item.get_untracked();
                                    let snapshot = self.snapshot.get_untracked();
                                    if person(&self.state.get_untracked(), &sender).is_some() && sender != snapshot.local
                                        && snapshot.directs.get(&lane).is_some_and(|c| c.listening && c.invitations.iter().any(|i| i.0 == id && i.1 == sender)) {
                                        self.request(reject.clone(), parallel::Request::Reject(lane, id), None);
                                    }
                                })))
                    }))
                    .child(ui::section_label("创建在线群聊（固定3–8名成员，含自己）"))
                    .child(ui::note(|| crate::lang::known("请选择已连接且支持群聊的成员；每人都须自行加入。").into()))
                    .child(each(move || {
                        let snapshot = self.snapshot.get();
                        self.state.get().directory.chat_members.into_iter().filter(|m| !m.pending && m.id != snapshot.local && group_peer_ready(&snapshot, &m.id)).map(|m| (m.id, m.name)).collect::<Vec<_>>()
                    }, |m| m.0.clone(), move |member, _| {
                        let controller = select_key.clone();
                        crate::locale_control_probe!(match member.get_untracked().0.as_str() { "example-member-0" => "locale-legacy-member-first", "example-member-1" => "locale-legacy-member-second", _ => "locale-legacy-other-member" },nsh_base::button()).accessibility_label(move || Some(SharedString::from(format!("{} {}",crate::lang::copy("选择群聊成员","Select group member"),member.get().1))))
                            .on_press(move || {
                                let (id, _) = member.get_untracked();
                                let snapshot = self.snapshot.get_untracked();
                                if !self.requests_blocked() && self.current(&controller) && !snapshot.local.is_empty() && id != snapshot.local && group_peer_ready(&snapshot, &id) && person(&self.state.get_untracked(), &id).is_some() {
                                    self.roster.update(|roster| { if !roster.remove(&id) && roster.len() < 7 { roster.insert(id); } });
                                }
                            })
                            .disabled(move || self.requests_blocked())
                            .h(px(44.)).rounded(px(8.)).px_3().items_start().justify_center()
                            .bg(move || rgb(if self.roster.get().contains(&member.get().0) {0xffefaa} else {0xf5f6f8}))
                            .child(text(move || format!("{} {}", if self.roster.get().contains(&member.get().0) {"✓"} else {"＋"},member.get().1)))
                    }))
                    .child(crate::locale_control_probe!("locale-legacy-create",ui::action("创建或加入群聊", move || !self.roster_ready(&ready_key), move || {
                        if self.roster_ready(&create_key) {
                            let Some(local) = self.local(&create_key) else { return; };
                            let mut ids = self.roster.get_untracked().into_iter().collect::<Vec<_>>(); ids.push(local);
                            self.request(create_key.clone(), parallel::Request::Join(ids), None);
                        }
                    })))
                    .child(ui::secondary("清空已选成员", move || self.roster.get().is_empty(), move || self.roster.set(BTreeSet::new())))
                    .child(ui::section_label("群聊邀请与已加入的群聊"))
                    .child(each(move || self.snapshot.get().groups.keys().cloned().collect::<Vec<_>>(), |cid| cid.clone(), move |cid, _| {
                        let id = cid.get_untracked();
                        let display_id = id.clone();
                        let status_id = id.clone();
                        let join_id = id.clone();
                        let join_gate_id = id.clone();
                        let join_label_id = id.clone();
                        let leave_id = id.clone();
                        let join_key = group_key.clone();
                        let gate_key = group_key.clone();
                        let leave_key = group_key.clone();
                        view().gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                            .child(text(move || {
                                let snapshot = self.snapshot.get();
                                snapshot.groups.get(&display_id).map_or_else(|| crate::lang::known("在线群聊已关闭").into(), |g| format!("{} · {}",crate::lang::known("在线群聊"),g.members.iter().filter_map(|id|person(&self.state.get(),id).map(|p|p.name)).collect::<Vec<_>>().join(if crate::lang::english(){", "}else{"、"})))
                            }).font_weight(FontWeight::SEMIBOLD))
                            .child(ui::note(move || {
                                let snapshot = self.snapshot.get();
                                snapshot.groups.get(&status_id).map_or_else(|| crate::lang::known("群聊已关闭。").into(), |g| group_note(&self.state.get(), &snapshot, g,crate::lang::english()))
                            }))
                            .child(crate::locale_control_probe!("locale-legacy-join",ui::reactive_action(move || {
                                let snapshot = self.snapshot.get();
                                if !snapshot.local.is_empty()
                                    && person(&self.state.get(), &snapshot.local).is_some()
                                    && snapshot.groups.get(&join_label_id).is_some_and(|g| g.joined.contains(&snapshot.local)) {
                                    crate::lang::known("重新加入")
                                } else {
                                    crate::lang::known("加入群聊")
                                }
                            }, move || !self.group_join_ready(&gate_key, &join_gate_id), move || {
                                if self.group_join_ready(&join_key, &join_id) && let Some(group) = self.snapshot.get_untracked().groups.get(&join_id) {
                                    self.request(join_key.clone(), parallel::Request::Join(group.members.clone()), None);
                                }
                            })))
                            .child(ui::secondary("不加入或退出群聊（保留本机历史）", move || self.requests_blocked(), move || {
                                if self.snapshot.get_untracked().groups.contains_key(&leave_id) { self.request(leave_key.clone(), parallel::Request::Leave(leave_id.clone()), None); }
                            }))
                    }))
                    .child(view()
                        .p(px(12.))
                        .gap_2()
                        .bg(rgb(0xffffff))
                        .child(ui::secondary("退出多会话模式（断开本机连接）", move || self.pending.get(), move || self.stop(&close, stop_tools)))
                        .child(ui::secondary("关闭连接设置", || false, move || self.settings.set(false)))));
        // Only the actual synthetic visual fixture has a 22px root marker.
        // Modal overlays normally cover the root. Preserve that existing
        // marker with a transparent, non-scrolling inset, as in D06/D10.
        // The production modal retains the original content/layout.
        #[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
        let content = if self.fixture_witness {
            view()
                .flex_1()
                .min_h(px(0.))
                .child(view().h(px(22.)).flex_shrink_0())
                .child(content)
                .into_element()
        } else {
            content.into_element()
        };
        nsh_base::dialog()
            .on_cancel(move || self.settings.set(false))
            .child(content)
    }

    fn roster_ready(self, key: &Key) -> bool {
        let snapshot = self.snapshot.get();
        let roster = self.roster.get();
        !self.requests_blocked()
            && self.current(key)
            && !snapshot.local.is_empty()
            && person(&self.state.get(), &snapshot.local).is_some()
            && (2..=7).contains(&roster.len())
            && roster.iter().all(|id| {
                id != &snapshot.local
                    && person(&self.state.get(), id).is_some()
                    && group_peer_ready(&snapshot, id)
            })
    }

    fn group_join_ready(self, key: &Key, cid: &ConversationId) -> bool {
        let snapshot = self.snapshot.get();
        !self.requests_blocked()
            && self.current(key)
            && !snapshot.local.is_empty()
            && snapshot.groups.get(cid).is_some_and(|g| {
                !g.ready
                    && (3..=8).contains(&g.members.len())
                    && g.members.contains(&snapshot.local)
                    && g.members.iter().all(|id| {
                        person(&self.state.get(), id).is_some() && group_peer_ready(&snapshot, id)
                    })
            })
    }
}

fn parallel_details(data: &vm::ScreenData, cid: &str) -> pane::PanelData {
    let current = data.selected().filter(|c| c.id == cid);
    let ready = pane::Snapshot {
        phase: if current.is_some() {
            vm::ReadPhase::Ready
        } else {
            vm::ReadPhase::Unavailable
        },
        has_snapshot: current.is_some(),
    };
    let unavailable = pane::Snapshot {
        phase: vm::ReadPhase::Unavailable,
        has_snapshot: false,
    };
    pane::PanelData {
        scope: data.scope.clone(),
        conversation_id: cid.into(),
        kind: Some(pane::PanelKind::Details),
        details: ready,
        files: unavailable,
        history: unavailable,
        can_open_member: false,
        can_open_connection_settings: current.is_some(),
        can_open_files: false,
        pinned: current.and_then(|c| c.pinned),
        muted: current.and_then(|c| c.muted),
        activity_writable: current.is_some_and(|c| c.activity_writable),
        connection_note: current.and_then(|c| c.connection_note.clone()),
        member_count: current.and_then(|c| c.member_count),
        members: current
            .map(|c| {
                c.members
                    .iter()
                    .cloned()
                    .map(|person| pane::Member { person, job: None })
                    .collect()
            })
            .unwrap_or_default(),
        file_rows: Vec::new(),
        history_rows: Vec::new(),
        history_search_available: false,
        history_searched: false,
        history_has_next: false,
        query: String::new(),
        notice: None,
    }
}
