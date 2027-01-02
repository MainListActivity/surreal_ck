//! Workspace-scoped group/2 presentation. No new authority: the actual
//! identity coordinator owns the one group actor, and the old private /
//! group/1 renderer stays mounted and independent while this view is open.
use super::super::parallel_v2 as v2;
use super::parallel_screen::group_controls as controls;
use super::*;
use crate::group_reinvite::{card as ri_card, state as ri};
use std::collections::BTreeMap;
use surreal_ck_native_identity::group_control as gc;

fn closed_snapshot(mut old: v2::Snapshot) -> v2::Snapshot {
    old.availability = v2::Availability::Failed;
    old.online.clear();
    old.invites.clear();
    if let Some(controls) = old.invitation_controls.as_mut() {
        controls.capability = ri::Capability::Unknown;
        controls.access = ri::Access::Unknown;
        controls.incoming.clear();
        controls.outgoing.clear();
        controls.joined.clear();
        controls.uncertain.clear();
    }
    for room in old.rooms.values_mut() {
        room.ready = false;
        room.joined = false;
        room.rejoin = false;
        room.waiting_authority = false;
        for member in &mut room.members {
            member.status = v2::MemberStatus::Unknown;
            member.retry = false;
            member.wait_retry = false;
            member.revoke = false;
        }
    }
    if let Some(create) = old.pending_create.as_mut() {
        create.recoverable = false;
    }
    for pending in &mut old.pending_local {
        pending.recoverable = false;
    }
    old.issue = Some(v2::Issue::Connection);
    old.error = Some("群聊后台已停止，原本机记录保留。请刷新；必要时重新选择工作区。".into());
    old
}
fn reply_label(error: &str, english: bool) -> String {
    if !english {
        return error.to_owned();
    }
    for notice in [
        ri::Notice::RateLimited,
        ri::Notice::RejectionAckRequired,
        ri::Notice::Conflict,
        ri::Notice::Uncertain,
        ri::Notice::Denied,
        ri::Notice::Failed,
    ] {
        if error == ri_card::copy(notice, false) {
            return ri_card::copy(notice, true).into();
        }
    }
    let text = match error {
        "本群已有8条消息等待送达确认，请稍后再试；不会自动重发。" => {
            "Eight messages are awaiting delivery confirmation. Wait and try again; nothing is resent automatically."
        }
        "尚无已加入并连接的成员，不能发送。" => {
            "No joined member is connected. You cannot send yet."
        }
        "群消息过长" => "The group message is too long.",
        "尚未确认加入本群，暂不能更改群聊偏好。" => {
            "You are not confirmed as joined to this group. Its preferences cannot be changed yet."
        }
        "请选择2–7位近期在线的工作区成员。" => {
            "Select two to seven recently online workspace members."
        }
        "本机同时使用的群聊已达8个。" => {
            "Eight groups are already in use on this device."
        }
        "请先恢复或明确放弃上次创建。" => {
            "Recover or explicitly abandon the previous creation first."
        }
        "原创建无法恢复，请明确放弃后再新建。" => {
            "The previous creation cannot be recovered. Explicitly abandon it before creating a new one."
        }
        "已获服务器确认，请恢复原群的本机记录。" => {
            "The server confirmed the operation. Recover local records for the original group."
        }
        "邀请已变化，请刷新。" => "The invitation changed. Refresh the group status.",
        "邀请已超时，请对方重新邀请。" => {
            "The invitation expired. Ask the sender for a new invitation."
        }
        "本机已退出；远端退出未确认，席位将按租约失效。" => {
            "You left locally. Remote departure is unconfirmed; the seat will expire."
        }
        "无法读取或保存群聊的本机加密记录，原记录保留。" => {
            "Encrypted local records could not be opened or saved. The originals are retained."
        }
        "群聊操作已获服务器确认，但本机加密记录未能打开或保存。请重试本机记录；不会再次发送创建或加入请求。" => {
            "The server confirmed the group operation, but encrypted local records could not be opened or saved. Retry local records; the operation is not sent again."
        }
        "群聊操作已获服务器确认，但原席位已失效；不会自动新建或加入。请明确放弃后再操作。" => {
            "The server confirmed the group operation, but the seat has expired. Nothing is created or joined automatically. Explicitly abandon it before another operation."
        }
        "群聊后台已停止，原本机记录保留。请刷新；必要时重新选择工作区。" => {
            "The group service stopped. Local records are retained. Refresh, or select the workspace again if necessary."
        }
        "群聊后台未能恢复，请重新选择工作区或重新登录。" => {
            "The group service could not recover. Select your workspace again or sign in again."
        }
        "群聊上一项操作尚未完成，请稍后再试。" => {
            "The previous group action is still processing. Wait and try again."
        }
        "群聊操作未获授权。请核对工作区和成员身份。" => {
            "This group operation was not allowed. Check your workspace and membership."
        }
        "当前工作区为只读，不能创建、加入或续租群聊。" => {
            "This workspace is read-only. Groups cannot be created, joined or renewed."
        }
        "群聊状态已变化，请刷新确认，不会自动再次操作。" => {
            "The group state changed. Refresh to confirm; the operation is not repeated automatically."
        }
        "群聊请求较多，请稍后再试。" => "Too many group requests. Wait and try again.",
        "操作结果尚未确认，请先刷新状态，不会自动重发。" => {
            "The operation result is unconfirmed. Refresh first; nothing is resent automatically."
        }
        "群聊或邀请已失效；请确认是否需要重新加入或另建群。" => {
            "The group or invitation is no longer available. Rejoin if possible or create a new group."
        }
        _ => "The group action was not confirmed. Check the status and try again.",
    };
    text.into()
}
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    epoch: u64,
    generation: u64,
    workspace: String,
}
#[derive(Clone, Copy)]
pub(in crate::identity_ui) struct Controller {
    identity: Signal<IdentityViewState>,
    commands: Stored<async_channel::Sender<Command>>,
    key: Signal<Option<Key>>,
    snapshot: Signal<v2::Snapshot>,
    active: Signal<bool>,
    setup: Signal<bool>,
    english: Signal<bool>,
    pending: Signal<bool>,
    invitation_pending: Signal<Option<ri::Intent>>,
    invitation_reply: Signal<Option<(ri::Intent, ri::ResultKind)>>,
    selected: Signal<Option<String>>,
    mobile: Signal<bool>,
    drafts: Signal<BTreeMap<String, String>>,
    submitted: Signal<Option<(String, String)>>,
    error: Signal<Option<String>>,
}
impl Controller {
    pub(in crate::identity_ui) fn new(
        identity: Signal<IdentityViewState>,
        commands: async_channel::Sender<Command>,
    ) -> Self {
        let c = Self {
            identity,
            commands: stored(commands),
            key: signal(None),
            snapshot: signal(v2::Snapshot::default()),
            active: signal(false),
            setup: signal(false),
            english: signal(false),
            pending: signal(false),
            invitation_pending: signal(None),
            invitation_reply: signal(None),
            selected: signal(None),
            mobile: signal(false),
            drafts: signal(BTreeMap::new()),
            submitted: signal(None),
            error: signal(None),
        };
        effect(move || {
            let state = identity.get();
            if c.key.get().is_some_and(|k| !Self::valid(&state, &k)) {
                c.reset(None);
            }
        });
        c
    }
    fn valid(state: &IdentityViewState, key: &Key) -> bool {
        state.signed_in
            && state.phase == Phase::Ready
            && state.directory.can_chat
            && state.epoch == key.epoch
            && state.directory.selected_slug.as_deref() == Some(&key.workspace)
    }
    fn current(self, key: &Key) -> bool {
        self.key.get_untracked().as_ref() == Some(key)
            && Self::valid(&self.identity.get_untracked(), key)
    }
    fn reset(self, key: Option<Key>) {
        self.key.set(key);
        self.snapshot.set(v2::Snapshot::default());
        self.active.set(false);
        self.setup.set(false);
        self.pending.set(false);
        self.invitation_pending.set(None);
        self.invitation_reply.set(None);
        self.selected.set(None);
        self.mobile.set(false);
        self.drafts.set(BTreeMap::new());
        self.submitted.set(None);
        self.error.set(None);
    }
    pub(in crate::identity_ui) fn active(self) -> bool {
        let state = self.identity.get();
        self.active.get() && self.key.get().is_some_and(|key| Self::valid(&state, &key))
    }
    pub(in crate::identity_ui) fn scope(self, epoch: u64, generation: u64, ready: bool) {
        let state = self.identity.get_untracked();
        if state.epoch != epoch {
            return;
        }
        let key = state.directory.selected_slug.clone().map(|workspace| Key {
            epoch,
            generation,
            workspace,
        });
        let key = key.filter(|key| ready && Self::valid(&state, key));
        let old = self.key.get_untracked();
        let reopen = self.active.get_untracked()
            && key.as_ref().zip(old.as_ref()).is_some_and(|(next, old)| {
                next.epoch == old.epoch && next.workspace == old.workspace
            });
        self.reset(key);
        if reopen {
            self.active.set(true);
            self.setup.set(true);
        }
    }
    fn accepts(self, epoch: u64, generation: u64) -> bool {
        self.key.get_untracked().is_some_and(|key| {
            key.epoch == epoch && key.generation == generation && self.current(&key)
        })
    }
    pub(in crate::identity_ui) fn closed(self, epoch: u64, generation: u64) {
        if !self.accepts(epoch, generation) {
            return;
        }
        let frozen = closed_snapshot(self.snapshot.get_untracked());
        self.error.set(frozen.error.clone());
        self.snapshot.set(frozen);
        self.pending.set(false);
        if let Some(intent) = self.invitation_pending.get_untracked() {
            self.invitation_reply
                .set(Some((intent, ri::ResultKind::Uncertain)));
        }
        self.invitation_pending.set(None);
        self.submitted.set(None);
    }
    pub(in crate::identity_ui) fn update(
        self,
        epoch: u64,
        generation: u64,
        snapshot: v2::Snapshot,
    ) {
        if !self.accepts(epoch, generation) {
            return;
        }
        let state = self.identity.get_untracked();
        let old = self.snapshot.get_untracked();
        // The server's authenticated participant, not a guessed directory row.
        if !snapshot.local.is_empty()
            && (!state
                .directory
                .chat_members
                .iter()
                .any(|m| !m.pending && m.id == snapshot.local)
                || (!old.local.is_empty() && old.local != snapshot.local))
        {
            self.reset(None);
            return;
        }
        if snapshot.local.is_empty() && !old.local.is_empty() {
            self.closed(epoch, generation);
            return;
        }
        self.snapshot.set(snapshot);
    }
    pub(in crate::identity_ui) fn reply(
        self,
        epoch: u64,
        generation: u64,
        result: Result<v2::Response, String>,
    ) {
        if !self.accepts(epoch, generation) {
            return;
        }
        self.pending.set(false);
        let submitted = self.submitted.get_untracked();
        let pending_invite = self.invitation_pending.get_untracked();
        self.invitation_pending.set(None);
        self.submitted.set(None);
        match result {
            Ok(v2::Response::Joined(id)) => {
                self.selected.set(Some(id.as_str().into()));
                self.mobile.set(true);
                self.setup.set(false);
            }
            Ok(v2::Response::Queued) => {
                if let Some((id, body)) = submitted {
                    self.drafts.update(|drafts| {
                        if drafts.get(&id) == Some(&body) {
                            drafts.remove(&id);
                        }
                    });
                }
            }
            Ok(v2::Response::Accepted) => {}
            Ok(v2::Response::Invitation {
                intent,
                result,
                joined,
            }) => {
                if pending_invite.as_ref() != Some(&intent) {
                    return;
                }
                self.invitation_reply.set(Some((intent, result)));
                // Keep the exact last-action result visible even if a newer read
                // removed the old card. It is not current invitation authority.
                let failure = match result {
                    ri::ResultKind::Recorded => None,
                    ri::ResultKind::RateLimited => Some(ri::Notice::RateLimited),
                    ri::ResultKind::RejectionAckRequired => Some(ri::Notice::RejectionAckRequired),
                    ri::ResultKind::Conflict => Some(ri::Notice::Conflict),
                    ri::ResultKind::Uncertain => Some(ri::Notice::Uncertain),
                    ri::ResultKind::Denied => Some(ri::Notice::Denied),
                    ri::ResultKind::Unavailable => Some(ri::Notice::Failed),
                };
                if let Some(notice) = failure {
                    self.error.set(Some(ri_card::copy(notice, false).into()));
                }
                if let Some(id) = joined {
                    self.selected.set(Some(id.as_str().into()));
                    self.mobile.set(true);
                    self.setup.set(false);
                }
            }
            Err(error) => {
                if let Some(intent) = pending_invite {
                    self.invitation_reply
                        .set(Some((intent, ri::ResultKind::Uncertain)));
                }
                self.error.set(Some(error));
            }
        }
    }
    fn request(self, key: &Key, request: v2::Request, submitted: Option<(String, String)>) {
        if !self.current(key) || self.pending.get_untracked() {
            return;
        }
        self.pending.set(true);
        self.invitation_pending.set(match &request {
            v2::Request::Invitation(intent) => Some(intent.clone()),
            _ => None,
        });
        self.submitted.set(submitted);
        self.error.set(None);
        if self
            .commands
            .get()
            .try_send(Command::Group(key.epoch, key.generation, request))
            .is_err()
        {
            self.pending.set(false);
            if let Some(intent) = self.invitation_pending.get_untracked() {
                self.invitation_reply
                    .set(Some((intent, ri::ResultKind::Uncertain)));
            }
            self.invitation_pending.set(None);
            self.submitted.set(None);
            self.error.set(Some("群聊操作未获后台确认。".into()));
        }
    }
    fn open(self) {
        if let Some(key) = self.key.get_untracked()
            && self.current(&key)
        {
            self.active.set(true);
            let snapshot = self.snapshot.get_untracked();
            self.setup.set(
                snapshot.rooms.is_empty()
                    || !snapshot.invites.is_empty()
                    || !snapshot.pending_local.is_empty()
                    || snapshot.pending_create.is_some(),
            );
        }
    }
    pub(super) fn entry(self) -> screen::GroupEntry {
        screen::GroupEntry {
            label: Rc::new(move || {
                let count = self.snapshot.get().invites.len();
                if self.english.get() {
                    if count > 0 {
                        format!("Groups ({count})")
                    } else {
                        "Groups".into()
                    }
                } else if count > 0 {
                    format!("群聊 ({count})")
                } else {
                    "群聊".into()
                }
            }),
            enabled: Rc::new(move || {
                self.key
                    .get()
                    .is_some_and(|key| Self::valid(&self.identity.get(), &key))
            }),
            open: Rc::new(move || self.open()),
        }
    }
    fn cid(self, key: &Key, id: &str) -> Option<ConversationId> {
        if !self.current(key) {
            return None;
        }
        self.snapshot
            .get_untracked()
            .rooms
            .keys()
            .find(|c| c.as_str() == id)
            .cloned()
    }
    fn project(self, key: &Key, previous: Option<&vm::ScreenData>) -> vm::ScreenData {
        let state = self.identity.get();
        let snapshot = self.snapshot.get();
        let english = self.english.get();
        let drafts = self.drafts.get();
        let pending = self.pending.get();
        let member = gc::member_key(&snapshot.local).map_or_else(
            || vm::Person {
                id: String::new(),
                name: if english {
                    "Current account"
                } else {
                    "当前账号"
                }
                .into(),
                picture: None,
            },
            |id| controls::person_for(&state, id),
        );
        let mut conversations = vec![];
        let available =
            Self::valid(&state, key) && snapshot.availability == v2::Availability::Supported;
        if !member.id.is_empty() {
            for (cid, room) in &snapshot.rooms {
                let id = cid.as_str().to_owned();
                let messages = room
                    .messages
                    .iter()
                    .map(|m| vm::Message {
                        id: if m.row.id.as_str().starts_with("local:") {
                            vm::MessageId::LocalPending(m.row.id.as_str().into())
                        } else {
                            vm::MessageId::Stable(m.row.id.as_str().into())
                        },
                        sender: controls::person_for(&state, &m.sender),
                        sequence: None,
                        time_label: String::new(),
                        time_at: Some(m.row.at),
                        day_label: String::new(),
                        body: m.row.text.clone(),
                        attachment: None,
                        delivery: if !m.row.mine {
                            vm::Delivery::Received
                        } else if m.targets.is_empty() {
                            vm::Delivery::Sending
                        } else {
                            vm::Delivery::GroupRecipients {
                                confirmed: m.confirmed.len() as u8,
                                targets: m.targets.len() as u8,
                                english,
                            }
                        },
                        reactions: None,
                    })
                    .collect::<Vec<_>>();
                let activity = room.activity.as_ref();
                let draft = drafts.get(&id).cloned().unwrap_or_default();
                conversations.push(vm::Conversation {
                    id,
                    title: room.meta.name.clone(),
                    picture: None,
                    kind: vm::ConversationKind::Group,
                    members: room
                        .meta
                        .roster
                        .iter()
                        .map(|id| controls::person_for(&state, id))
                        .collect(),
                    member_count: Some(room.meta.roster.len()),
                    summary: messages.last().map_or_else(String::new, |m| m.body.clone()),
                    time_label: String::new(),
                    time_at: messages.last().and_then(|m| m.time_at),
                    unread: activity.and_then(|a| u32::try_from(a.unread).ok()),
                    pinned: activity.map(|a| a.pinned),
                    muted: activity.map(|a| a.muted),
                    activity_writable: available && room.joined && !pending && activity.is_some(),
                    text_only: true,
                    draft_writable: true,
                    latest_received: activity
                        .and_then(|a| a.latest.as_ref())
                        .map(|id| vm::MessageId::Stable(id.as_str().into())),
                    connection_note: Some(controls::note(room, english)),
                    announcement: None,
                    messages,
                    thread_phase: vm::ReadPhase::Ready,
                    can_compose: available && room.ready && !pending && draft.len() <= 8192,
                    draft,
                });
            }
        }
        conversations.sort_by(|a, b| {
            b.pinned
                .unwrap_or(false)
                .cmp(&a.pinned.unwrap_or(false))
                .then(b.time_at.cmp(&a.time_at))
                .then(a.id.cmp(&b.id))
        });
        let selected_id = self
            .selected
            .get()
            .filter(|id| conversations.iter().any(|c| c.id == *id));
        vm::ScreenData {
            scope: vm::ScreenScope {
                provenance: vm::Provenance::Live,
                workspace_id: key.workspace.clone(),
                account_id: member.id.clone(),
                generation: key.generation,
            },
            account: member,
            conversations,
            mobile_thread: selected_id.is_some() && self.mobile.get(),
            selected_id,
            list_phase: match snapshot.availability {
                v2::Availability::Checking => vm::ReadPhase::Loading,
                v2::Availability::Failed => vm::ReadPhase::Failed,
                v2::Availability::Unsupported => {
                    if snapshot.history == v2::LocalHistory::Ready {
                        vm::ReadPhase::Ready
                    } else {
                        vm::ReadPhase::Unavailable
                    }
                }
                v2::Availability::Supported => {
                    if snapshot.history == v2::LocalHistory::Failed {
                        vm::ReadPhase::Failed
                    } else {
                        vm::ReadPhase::Ready
                    }
                }
            },
            parallel_mode: true,
            list_status: snapshot.error.as_ref().map(|error| {
                snapshot
                    .issue
                    .and_then(|issue| issue.keychain_label(english))
                    .map(str::to_owned)
                    .unwrap_or_else(|| reply_label(error, english))
            }),
            query: String::new(),
            filter: previous.map_or(vm::Filter::All, |p| p.filter),
            expanded_composer: previous.is_some_and(|p| p.expanded_composer),
            notice: self.error.get().map(|error| reply_label(&error, english)),
        }
    }
    pub(in crate::identity_ui) fn screen(
        self,
        visible: impl Fn() -> bool + Copy + 'static,
        allow_submit: impl Fn() -> bool + Copy + 'static,
        navigate: impl Fn(Page) + Copy + 'static,
        account_open: Signal<bool>,
    ) -> impl IntoElement {
        view().flex_1().min_h(px(0.)).min_w(px(0.)).child(each(
            move || {
                self.key
                    .get()
                    .filter(|_| self.active())
                    .map(|key| (key, self.snapshot.get().local))
                    .into_iter()
                    .collect::<Vec<_>>()
            },
            |item| item.clone(),
            move |item, _| {
                self.mount(
                    item.get_untracked().0,
                    visible,
                    allow_submit,
                    navigate,
                    account_open,
                )
            },
        ))
    }
    fn mount(
        self,
        key: Key,
        visible: impl Fn() -> bool + Copy + 'static,
        allow_submit: impl Fn() -> bool + Copy + 'static,
        navigate: impl Fn(Page) + Copy + 'static,
        account_open: Signal<bool>,
    ) -> impl IntoElement {
        let data = signal(self.project(&key, None));
        let tracking = key.clone();
        effect(move || {
            let projected = self.project(&tracking, Some(&data.get_untracked()));
            if projected != data.get_untracked() {
                data.set(projected);
            }
        });
        let live = key.clone();
        let dispatch = Rc::new(move |intent: vm::ScopedIntent| {
            if !visible()
                || !self.active()
                || !self.current(&live)
                || data.get_untracked().scope != intent.scope
                || self.setup.get_untracked()
            {
                return;
            }
            let current = data.get_untracked();
            let interactive =
                allow_submit() && !account_open.get_untracked() && lifecycle().name() == "active";
            match intent.action {
                vm::Intent::OpenConversation(id) if self.cid(&live, &id).is_some() => {
                    self.selected.set(Some(id));
                    self.mobile.set(true);
                }
                vm::Intent::BackToList => self.mobile.set(false),
                vm::Intent::SelectFilter(filter) => data.update(|d| d.filter = filter),
                vm::Intent::ChangeDraft { conversation, text }
                    if interactive
                        && current.selected_id.as_ref() == Some(&conversation)
                        && self.cid(&live, &conversation).is_some() =>
                {
                    if text.len() <= 8192 {
                        self.drafts.update(|drafts| {
                            drafts.insert(conversation, text);
                        });
                    }
                }
                vm::Intent::SubmitDraft { conversation }
                    if interactive
                        && current.selected_id.as_ref() == Some(&conversation)
                        && current.selected().is_some_and(|c| c.can_compose) =>
                {
                    if let Some(cid) = self.cid(&live, &conversation)
                        && let Some(body) = self
                            .drafts
                            .get_untracked()
                            .get(&conversation)
                            .filter(|body| !body.trim().is_empty() && body.len() <= 8192)
                            .cloned()
                    {
                        self.request(
                            &live,
                            v2::Request::Send(cid, body.clone()),
                            Some((conversation, body)),
                        );
                    }
                }
                vm::Intent::ReadThrough {
                    conversation,
                    id: vm::MessageId::Stable(id),
                } if interactive
                    && current.selected_id.as_ref() == Some(&conversation)
                    && current
                        .selected()
                        .is_some_and(|room| room.activity_writable) =>
                {
                    if let Some(cid) = self.cid(&live, &conversation)
                        && let Some(room) = self.snapshot.get_untracked().rooms.get(&cid)
                        && let Some(activity) = room.activity.as_ref()
                        && activity.unread > 0
                        && let Some(latest) = activity
                            .latest
                            .as_ref()
                            .filter(|latest| latest.as_str() == id)
                        && room
                            .messages
                            .iter()
                            .any(|m| !m.row.mine && m.row.id == *latest)
                    {
                        self.request(
                            &live,
                            v2::Request::Change(cid, Change::ReadThrough(latest.clone())),
                            None,
                        );
                    }
                }
                vm::Intent::ToggleComposer => {
                    data.update(|d| d.expanded_composer = !d.expanded_composer)
                }
                vm::Intent::OpenTool(
                    vm::Tool::NewConversation | vm::Tool::ParallelMode | vm::Tool::Details,
                ) => self.setup.set(true),
                vm::Intent::OpenTool(vm::Tool::Meetings) => navigate(Page::Meeting),
                vm::Intent::OpenTool(vm::Tool::Contacts) => navigate(Page::Members),
                vm::Intent::OpenTool(vm::Tool::Files) => navigate(Page::Files),
                vm::Intent::OpenTool(vm::Tool::Settings) => navigate(Page::Settings),
                vm::Intent::OpenTool(vm::Tool::Profile) => account_open.set(true),
                vm::Intent::DismissNotice => self.error.set(None),
                vm::Intent::RetryRead(_) => self.request(&live, v2::Request::Refresh, None),
                _ => {}
            }
        });
        let read_key = key.clone();
        let presentation = screen::Presentation::new(data, dispatch, no_asset)
            .with_history_cap(compact_history_cap)
            // Reuse #1479's actual visible latest incoming row witness; no
            // read on hidden/setup/account, keyboard overlay, or stale scope.
            .with_read_visibility(move || {
                visible()
                    && self.active()
                    && self.current(&read_key)
                    && allow_submit()
                    && !account_open.get()
                    && !self.setup.get()
            });
        let control_key = key.clone();
        view()
            .flex_1()
            .min_h(px(0.))
            .min_w(px(0.))
            .child(
                view()
                    .flex_row()
                    .flex_wrap()
                    .gap_2()
                    .px_2()
                    .py_1()
                    .child(controls::action(
                        "group-back",
                        move || {
                            if self.english.get() {
                                "Back to messages"
                            } else {
                                "返回消息"
                            }
                        },
                        || false,
                        move || self.active.set(false),
                    ))
                    .child(controls::action(
                        "group-toggle",
                        move || match (self.english.get(), self.setup.get()) {
                            (false, true) => "查看群聊",
                            (true, true) => "View groups",
                            (false, false) => "建群与邀请设置",
                            (true, false) => "Group setup & invitations",
                        },
                        || false,
                        move || self.setup.set(!self.setup.get_untracked()),
                    )),
            )
            .child(when(
                move || self.setup.get() && self.error.get().is_some(),
                move || {
                    view().px_2().child(ui::note(move || {
                        self.error.get().map_or_else(String::new, |error| {
                            reply_label(&error, self.english.get())
                        })
                    }))
                },
            ))
            .child(
                view()
                    .flex_1()
                    .min_h(px(0.))
                    .style_when(move || self.setup.get(), |s| s.hidden())
                    .child(screen::screen(presentation)),
            )
            .child(when(
                move || self.setup.get(),
                move || {
                    let key = control_key.clone();
                    let dispatch = Rc::new(move |request| {
                        let preference = match &request {
                            v2::Request::Change(cid, Change::Pin(_) | Change::Mute(_)) => {
                                lifecycle().name() == "active"
                                    && self.selected.get_untracked().as_deref()
                                        == Some(cid.as_str())
                                    && self
                                        .snapshot
                                        .get_untracked()
                                        .rooms
                                        .get(cid)
                                        .is_some_and(|r| r.joined && r.activity.is_some())
                            }
                            v2::Request::Change(_, Change::ReadThrough(_)) => false,
                            _ => true,
                        };
                        if preference
                            && visible()
                            && allow_submit()
                            && !account_open.get_untracked()
                            && self.active()
                            && self.setup.get_untracked()
                            && self.current(&key)
                        {
                            self.request(&key, request, None)
                        }
                    });
                    crate::low_window_probe!("group-scroll", scroll())
                        .flex_1()
                        .min_h(px(0.))
                        .keyboard_taps(KeyboardTaps::Handled)
                        .px_2()
                        .child(controls::card(
                            self.snapshot,
                            self.identity,
                            self.english,
                            self.selected,
                            self.invitation_reply,
                            move || self.pending.get() || !allow_submit() || account_open.get(),
                            dispatch,
                        ))
                },
            ))
    }
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "group_screen/isolated.rs"]
mod isolated;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(in crate::identity_ui) use isolated::fixture;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    #[test]
    fn closed_group_keeps_read_only_history_and_english_feedback_is_not_raw() {
        let group = gc::Group {
            id: "c".repeat(64),
            name: "Synthetic".into(),
            creator: "a".into(),
            roster: vec!["a".into(), "b".into(), "c".into()],
        };
        let direct = Direct::group_v2("ws_fixture", "user:a", &group.id).unwrap();
        let cid = direct.conversation.clone();
        let id = direct.group_message("user:b", &"d".repeat(64));
        let row = v2::MessageView {
            sender: "b".into(),
            row: Message {
                id,
                mine: false,
                text: "local original".into(),
                delivery: Delivery::Sent,
                at: std::time::SystemTime::now(),
            },
            targets: BTreeSet::from(["a".into()]),
            confirmed: BTreeSet::new(),
        };
        let room = v2::RoomView {
            meta: group.clone(),
            members: vec![v2::MemberStatusView {
                member: "b".into(),
                status: v2::MemberStatus::Connected,
                revoke: false,
                retry: true,
                wait_retry: true,
            }],
            messages: vec![row.clone()],
            activity: Some(Activity::default()),
            ready: true,
            pending_count: 1,
            joined: true,
            rejoin: true,
            waiting_authority: false,
        };
        let snapshot = v2::Snapshot {
            availability: v2::Availability::Supported,
            local: "user:a".into(),
            online: BTreeMap::from([("b".into(), true)]),
            invites: vec![gc::Invite {
                group: group.clone(),
                expires_unix: 123,
            }],
            rooms: BTreeMap::from([(cid.clone(), room)]),
            pending_local: vec![v2::PendingLocalView {
                group,
                created: true,
                recoverable: true,
            }],
            ..v2::Snapshot::default()
        };
        let empty = closed_snapshot(v2::Snapshot::default());
        assert!(
            empty.availability == v2::Availability::Failed
                && empty.local.is_empty()
                && empty.rooms.is_empty()
                && empty.error.is_some()
        );
        let after = closed_snapshot(snapshot);
        assert!(after.availability == v2::Availability::Failed);
        assert!(after.online.is_empty() && after.invites.is_empty());
        assert_eq!(after.rooms[&cid].messages.len(), 1);
        assert_eq!(after.rooms[&cid].messages[0].row.text, "local original");
        let room = &after.rooms[&cid];
        assert!(!room.ready && !room.joined && !room.rejoin && !room.waiting_authority);
        assert!(
            room.members[0].status == v2::MemberStatus::Unknown
                && !room.members[0].retry
                && !room.members[0].wait_retry
                && !room.members[0].revoke
        );
        assert!(!after.pending_local[0].recoverable);
        assert_eq!(
            reply_label("群聊后台未能恢复，请重新选择工作区或重新登录。", true),
            "The group service could not recover. Select your workspace again or sign in again."
        );
        assert_eq!(
            reply_label("未知的诊断原文", true),
            "The group action was not confirmed. Check the status and try again."
        );
        assert_eq!(
            reply_label("邀请已变化，请刷新。", false),
            "邀请已变化，请刷新。"
        );
    }
    #[test]
    fn terminal_invitation_authority_and_actual_feedback_are_scoped() {
        let mut value = v2::Snapshot::default();
        let room = "a".repeat(64);
        value.invitation_controls = Some(v2::InvitationControls {
            capability: ri::Capability::Reinvite,
            access: ri::Access::Writable,
            workspace: "ws_fixture".into(),
            actor: "a".into(),
            session: 1,
            read: 2,
            server_now: 100,
            incoming: Default::default(),
            outgoing: Default::default(),
            joined: BTreeSet::from([room.clone()]),
            uncertain: BTreeSet::from([(room, "b".into())]),
        });
        let closed = closed_snapshot(value).invitation_controls.unwrap();
        assert_eq!(closed.capability, ri::Capability::Unknown);
        assert_eq!(closed.access, ri::Access::Unknown);
        assert!(
            closed.incoming.is_empty()
                && closed.outgoing.is_empty()
                && closed.joined.is_empty()
                && closed.uncertain.is_empty()
        );
        for notice in [
            ri::Notice::RateLimited,
            ri::Notice::RejectionAckRequired,
            ri::Notice::Conflict,
            ri::Notice::Uncertain,
            ri::Notice::Denied,
            ri::Notice::Failed,
        ] {
            assert_eq!(
                reply_label(ri_card::copy(notice, false), true),
                ri_card::copy(notice, true)
            );
            assert_eq!(
                reply_label(ri_card::copy(notice, false), false),
                ri_card::copy(notice, false)
            );
        }
    }
}
