//! One normal authenticated workspace coordinator for 127 and optional 128. The old bilateral
//! workers and group/1 remain independent. Only data-channel Chat is used.
use super::*;
use crate::collaboration::MessageId;
use crate::collaboration::history::group_v2::{self, Body, Meta};
use crate::group_reinvite::state as ri;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::atomic::{AtomicBool, Ordering},
    time::{Instant, SystemTime},
};
use surreal_ck_native_identity::group_control::reinvite as wire128;
use surreal_ck_native_identity::{IceServers, group_control as gc};
use surreal_ck_peer_transport::{Route as TransportRoute, chat::Chat};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
};
const UNAVAILABLE: &str = "群聊状态未确认，请检查连接后重试。";
const HISTORY: &str = "无法读取或保存群聊的本机加密记录，原记录保留。";
const LIMIT: usize = 8;
const MAX_UNRESOLVED_INVITATIONS: usize = LIMIT * 7;
const SEND_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_PENDING_PER_ROOM: usize = 8;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum Availability {
    #[default]
    Checking,
    Supported,
    Unsupported,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RefreshAction {
    Reconnect,
    ProbeReinvite,
    Sync,
}
fn refresh_action(
    availability: Availability,
    extension: ri::Capability,
    healthy_socket: bool,
) -> RefreshAction {
    if availability == Availability::Unsupported || !healthy_socket {
        RefreshAction::Reconnect
    } else if extension != ri::Capability::Reinvite {
        RefreshAction::ProbeReinvite
    } else {
        RefreshAction::Sync
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemberStatus {
    Pending,
    PendingUnknown,
    Unknown,
    Rejected,
    Revoked,
    Expired,
    Unavailable,
    Offline,
    Connecting,
    Connected,
    Failed,
    SelfJoined,
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct MemberStatusView {
    pub member: String,
    pub status: MemberStatus,
    pub revoke: bool,
    pub retry: bool,
    pub wait_retry: bool,
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct MessageView {
    pub sender: String,
    pub row: Message,
    pub targets: BTreeSet<String>,
    pub confirmed: BTreeSet<String>,
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct RoomView {
    pub meta: gc::Group,
    pub members: Vec<MemberStatusView>,
    pub messages: Vec<MessageView>,
    pub activity: Option<Activity>,
    pub ready: bool,
    pub pending_count: usize,
    pub joined: bool,
    pub waiting_authority: bool,
    pub rejoin: bool,
}
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum LocalHistory {
    #[default]
    NotOpened,
    Ready,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Issue {
    Connection,
    Denied,
    ReadOnly,
    Conflict,
    RateLimited,
    RejectionAckRequired,
    Uncertain,
    RoomUnavailable,
    CreateUnrecoverable,
    History,
    #[cfg(any(target_os = "macos", test))]
    Keychain(crate::collaboration::history::KeychainFailure),
    IdentityChanged,
}
impl Issue {
    fn history(error: std::io::Error) -> Self {
        #[cfg(any(target_os = "macos", test))]
        if let Some(reason) = crate::collaboration::history::KeychainFailure::classify(&error) {
            return Self::Keychain(reason);
        }
        let _ = error;
        Self::History
    }
    fn is_history(self) -> bool {
        match self {
            Self::History => true,
            #[cfg(any(target_os = "macos", test))]
            Self::Keychain(_) => true,
            _ => false,
        }
    }
    pub(crate) fn keychain_label(self, english: bool) -> Option<&'static str> {
        #[cfg(any(target_os = "macos", test))]
        if let Self::Keychain(reason) = self {
            return Some(reason.label(english));
        }
        let _ = english;
        None
    }
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct PendingCreateView {
    pub name: String,
    pub members: Vec<String>,
    pub recoverable: bool,
}
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct PendingLocalView {
    pub group: gc::Group,
    pub created: bool,
    pub recoverable: bool,
}
pub(crate) use crate::group_reinvite::adapter::InvitationControls;
#[derive(Clone)]
struct InviteFlight {
    expected: String,
    // A lost receipt never generates another nonce for that unresolved action.
    _nonce: String,
}
impl InviteFlight {
    fn unresolved(&self, observed: Option<&wire128::OutgoingV2>) -> bool {
        // Missing rows/old poll cannot prove failure. Only an actual 128
        // read with a replacement generation or accepted seat resolves it.
        observed.is_none_or(|row| {
            row.invite_generation == self.expected && row.state != gc::State::Accepted
        })
    }
}
#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub availability: Availability,
    pub history: LocalHistory,
    pub local: String,
    pub online: BTreeMap<String, bool>,
    pub invites: Vec<gc::Invite>,
    pub rooms: BTreeMap<ConversationId, RoomView>,
    pub page: usize,
    pub page_count: usize,
    pub error: Option<String>,
    pub issue: Option<Issue>,
    pub pending_create: Option<PendingCreateView>,
    pub pending_local: Vec<PendingLocalView>,
    pub invitation_controls: Option<InvitationControls>,
}
#[derive(Clone)]
pub(crate) enum Request {
    Refresh,
    OpenHistory,
    Page(usize, Vec<String>),
    Create { name: String, members: Vec<String> },
    RecoverCreate,
    AbandonCreate,
    RecoverLocal(String),
    AbandonLocal(String),
    Join(String),
    Reject(String),
    Leave(ConversationId),
    Rejoin(ConversationId),
    Revoke(ConversationId, String),
    Invitation(ri::Intent),
    RetryLink(ConversationId, String),
    WaitRetry(ConversationId, String),
    Send(ConversationId, String),
    Change(ConversationId, Change),
}
#[derive(Clone)]
pub(crate) enum Response {
    Accepted,
    Joined(ConversationId),
    Queued,
    Invitation {
        intent: ri::Intent,
        result: ri::ResultKind,
        joined: Option<ConversationId>,
    },
}
type Call = (Request, oneshot::Sender<Result<Response, String>>);
pub(crate) struct Handle {
    calls: async_channel::Sender<Call>,
    pub(crate) updates: watch::Receiver<Snapshot>,
    stop: Option<oneshot::Sender<()>>,
    authority: Arc<AtomicBool>,
    task: JoinHandle<Result<(), String>>,
    stop_result: Option<Result<(), String>>,
}
impl Handle {
    pub(crate) fn finished(&self) -> bool {
        self.task.is_finished()
    }
    pub(crate) fn enqueue(
        &self,
        r: Request,
    ) -> Result<oneshot::Receiver<Result<Response, String>>, String> {
        if !self.authority.load(Ordering::Acquire) {
            return Err(UNAVAILABLE.into());
        }
        let (tx, rx) = oneshot::channel();
        self.calls
            .try_send((r, tx))
            .map_err(|_| UNAVAILABLE.to_owned())?;
        Ok(rx)
    }
    pub(crate) fn request_stop(&mut self) {
        self.authority.store(false, Ordering::Release);
        self.calls.close();
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
    }
    pub(crate) async fn stop(&mut self) -> Result<(), String> {
        self.stop_with_timeout(Duration::from_secs(25)).await
    }
    async fn stop_with_timeout(&mut self, timeout: Duration) -> Result<(), String> {
        if let Some(result) = &self.stop_result {
            return result.clone();
        }
        self.request_stop();
        // Retain the task on timeout. No clear or account switch while its
        // in-flight local encryption/write might still finish.
        let result = tokio::time::timeout(timeout, &mut self.task)
            .await
            .map_err(|_| "群聊仍在关闭，本机记录未清除或切换；请稍后重试关闭。".to_owned())?
            .unwrap_or_else(|_| Err("群聊后台意外结束，关闭未确认。".to_owned()));
        self.stop_result = Some(result.clone());
        result
    }
}
fn control_available(
    availability: Availability,
    session_current: bool,
    connection_current: bool,
) -> bool {
    availability == Availability::Supported && session_current && connection_current
}
fn expire_presence(online: &mut BTreeMap<String, bool>, deadline: Option<Instant>, now: Instant) {
    if deadline.is_none_or(|d| now >= d) {
        online.clear();
    }
}
#[derive(Default)]
struct Budget {
    entries: VecDeque<Instant>,
}
impl Budget {
    fn take(&mut self, now: Instant, limit: usize, window: Duration, spacing: Duration) -> bool {
        while self
            .entries
            .front()
            .is_some_and(|at| now.duration_since(*at) >= window)
        {
            self.entries.pop_front();
        }
        if self.entries.len() >= limit
            || self
                .entries
                .back()
                .is_some_and(|at| now.duration_since(*at) < spacing)
        {
            return false;
        }
        self.entries.push_back(now);
        true
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Waiting,
    Gathering,
    Prepared,
    AwaitAnswer,
    AwaitOpen,
    Connected,
    Failed,
}
struct Edge {
    peer_epoch: String,
    attempt: u32,
    nonce: String,
    route: gc::Route,
    phase: Phase,
    until: Instant,
    posted: bool,
    chat: Option<Arc<Chat>>,
    events: Option<mpsc::Receiver<surreal_ck_peer_transport::chat::Event>>,
    raw: Option<String>,
    offer_hash: Option<String>,
}
impl Edge {
    fn waiting(epoch: String, now: Instant) -> Self {
        Self {
            peer_epoch: epoch,
            attempt: 0,
            nonce: String::new(),
            route: gc::Route::Direct,
            phase: Phase::Waiting,
            until: now + Duration::from_secs(120),
            posted: false,
            chat: None,
            events: None,
            raw: None,
            offer_hash: None,
        }
    }
    fn connected(&self) -> bool {
        self.phase == Phase::Connected
            && self
                .chat
                .as_ref()
                .is_some_and(|c| !c.termination_observer().is_terminated())
    }
    async fn close(&mut self) -> bool {
        self.events = None;
        self.raw = None;
        if let Some(chat) = self.chat.take() {
            return tokio::time::timeout(Duration::from_secs(2), chat.close())
                .await
                .is_ok_and(|r| r.is_ok());
        }
        true
    }
}
#[derive(Clone, PartialEq, Eq)]
struct TargetBinding {
    peer_epoch: String,
    attempt: u32,
    nonce: String,
    transport_generation: u64,
}
impl Edge {
    fn target_binding(&self) -> Option<TargetBinding> {
        let chat = self.chat.as_ref()?;
        if !self.connected() {
            return None;
        }
        Some(TargetBinding {
            peer_epoch: self.peer_epoch.clone(),
            attempt: self.attempt,
            nonce: self.nonce.clone(),
            transport_generation: chat.connection_epoch(),
        })
    }
}
struct Pending {
    row: Message,
    body: Body,
    until: Instant,
    terminal: BTreeSet<String>,
    bindings: BTreeMap<String, TargetBinding>,
}
struct Room {
    meta: Meta,
    store: Archive,
    proof: Option<gc::Proof>,
    view: Option<gc::View>,
    clock: Option<gc::Clock>,
    initial_deadline: Option<Instant>,
    edges: BTreeMap<String, Edge>,
    activity: Option<Activity>,
    messages: Vec<MessageView>,
    pending: BTreeMap<MessageId, Pending>,
    locally_left: bool,
}
impl Room {
    fn live(&self, actor: &str, now: Instant) -> bool {
        self.proof.is_some()
            && !self.locally_left
            && self
                .clock
                .and_then(|c| {
                    self.view
                        .as_ref()?
                        .seat(actor)
                        .filter(|s| s.epoch == self.meta.last_epoch)
                        .and_then(|s| c.deadline(s.lease_expires_unix))
                })
                .is_some_and(|t| now < t)
    }
    fn peer_live(&self, peer: &str, epoch: &str, now: Instant) -> bool {
        self.clock
            .and_then(|c| {
                self.view
                    .as_ref()?
                    .seat(peer)
                    .filter(|s| s.epoch == epoch)
                    .and_then(|s| c.deadline(s.lease_expires_unix))
            })
            .is_some_and(|d| now < d)
    }
    fn recipients(&self, actor: &str, now: Instant) -> BTreeSet<String> {
        if !self.live(actor, now) {
            return BTreeSet::new();
        }
        self.edges
            .iter()
            .filter(|(m, e)| e.connected() && self.peer_live(m, &e.peer_epoch, now))
            .map(|(m, _)| m.clone())
            .collect()
    }
    fn local_epoch(&self, actor: &str) -> Option<&str> {
        self.view.as_ref()?.seat(actor).map(|s| s.epoch.as_str())
    }
    fn append(&mut self, row: MessageView) {
        if let Some(old) = self.messages.iter_mut().find(|m| m.row.id == row.row.id) {
            *old = row;
        } else {
            self.messages.push(row);
            if self.messages.len() > first_screen::MESSAGE_LIMIT {
                self.messages.remove(0);
            }
        }
    }
    async fn disconnect(&mut self) -> bool {
        let mut jobs = JoinSet::new();
        for mut edge in std::mem::take(&mut self.edges).into_values() {
            jobs.spawn(async move { edge.close().await });
        }
        let mut confirmed = true;
        while let Some(r) = jobs.join_next().await {
            confirmed &= r.is_ok_and(|v| v);
        }
        confirmed
    }
    async fn handle_frame(
        &mut self,
        actor: &str,
        peer: &str,
        binding: &TargetBinding,
        frame: &str,
    ) -> Result<(), String> {
        let now = Instant::now();
        if !self.live(actor, now) || !self.peer_live(peer, &binding.peer_epoch, now) {
            return Ok(());
        }
        let Some(edge) = self
            .edges
            .get(peer)
            .filter(|e| e.target_binding().as_ref() == Some(binding))
        else {
            return Ok(());
        };
        let Some(chat) = edge.chat.clone() else {
            return Ok(());
        };
        let Ok(wire) = serde_json::from_str::<Wire>(frame) else {
            return Ok(());
        };
        match wire {
            Wire::Say {
                room: wire_room,
                nonce,
                text,
                targets,
            } => {
                if wire_room != self.meta.group.id
                    || !gc::valid_id(&nonce)
                    || text.trim().is_empty()
                    || text.len() > 8192
                    || !targets.contains(actor)
                    || targets.contains(peer)
                    || targets.iter().any(|t| !self.meta.group.roster.contains(t))
                {
                    return Ok(());
                }
                let row = Message {
                    id: message_id(&self.store, peer, &nonce),
                    mine: false,
                    text: text.clone(),
                    delivery: Delivery::Sent,
                    at: SystemTime::now(),
                };
                let body = Body {
                    sender: peer.into(),
                    nonce,
                    text,
                    targets: targets.clone(),
                    confirmed: BTreeSet::new(),
                };
                match self.store.group_record(&self.meta, row, body).await {
                    Ok((row, activity)) => {
                        let id = row.id.clone();
                        self.activity = Some(activity);
                        self.append(MessageView {
                            sender: peer.into(),
                            row,
                            targets,
                            confirmed: BTreeSet::new(),
                        });
                        if self.live(actor, Instant::now())
                            && self.peer_live(peer, &binding.peer_epoch, Instant::now())
                            && !chat.termination_observer().is_terminated()
                            && let Ok(ack) = encode(&Wire::Ack {
                                room: wire_room,
                                id,
                            })
                        {
                            let _ =
                                tokio::time::timeout(Duration::from_secs(2), chat.send_text(&ack))
                                    .await;
                        }
                    }
                    Err(_) => return Err(HISTORY.into()),
                }
            }
            Wire::Ack {
                room: wire_room,
                id,
            } if wire_room == self.meta.group.id => {
                if let Some(p) = self.pending.get_mut(&id).filter(|p| {
                    p.bindings.get(peer) == Some(binding)
                        && Instant::now() < p.until
                        && !p.terminal.contains(peer)
                }) {
                    if !p.body.confirmed.insert(peer.into()) {
                        return Ok(());
                    }
                    // Persist this specific real ACK before publishing it; no
                    // assumption that any other target has received the text.
                    let (saved, activity) = self
                        .store
                        .group_ack(&self.meta, p.row.clone(), p.body.clone())
                        .await
                        .map_err(|_| HISTORY)?;
                    self.activity = Some(activity);
                    let done = p
                        .body
                        .targets
                        .iter()
                        .all(|m| p.body.confirmed.contains(m) || p.terminal.contains(m));
                    if let Some(row) = self.messages.iter_mut().find(|m| m.row.id == id) {
                        row.confirmed = p.body.confirmed.clone();
                        if done {
                            row.row = saved;
                        }
                    }
                    if done && !Hub::finish_pending(self, &id).await {
                        return Err(HISTORY.into());
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
    async fn change_activity(&mut self, actor: &str, change: Change) -> Result<(), String> {
        // Preserve the old group detail preference boundary: a currently
        // joined, authorized group with actually loaded local activity.
        // ReadThrough still requires the UI's independent latest visible-row
        // witness; every v2 local activity write also requires this same joined seat.
        if !self.live(actor, Instant::now()) || self.activity.is_none() {
            return Err("尚未确认加入本群，暂不能更改群聊偏好。".into());
        }
        self.activity = Some(self.store.change(change).await.map_err(|_| HISTORY)?);
        Ok(())
    }
    async fn send_text(&mut self, actor: &str, text: String) -> Result<Response, String> {
        if text.trim().is_empty() || text.len() > 8192 {
            return Err(UNAVAILABLE.into());
        }
        if self.pending.len() >= MAX_PENDING_PER_ROOM {
            return Err("本群已有8条消息等待送达确认，请稍后再试；不会自动重发。".into());
        }
        let bindings = self
            .recipients(actor, Instant::now())
            .into_iter()
            .filter_map(|peer| Some((peer.clone(), self.edges.get(&peer)?.target_binding()?)))
            .collect::<BTreeMap<_, _>>();
        let targets = bindings.keys().cloned().collect::<BTreeSet<_>>();
        if targets.is_empty() {
            return Err("尚无已加入并连接的成员，不能发送。".into());
        }
        let nonce = gc::random_id().map_err(|_| UNAVAILABLE)?;
        let row = Message {
            id: message_id(&self.store, actor, &nonce),
            mine: true,
            text: text.clone(),
            delivery: Delivery::Sending,
            at: SystemTime::now(),
        };
        let body = Body {
            sender: actor.to_owned(),
            nonce: nonce.clone(),
            text: text.clone(),
            targets: targets.clone(),
            confirmed: BTreeSet::new(),
        };
        let frame = encode(&Wire::Say {
            room: self.meta.group.id.clone(),
            nonce,
            text,
            targets: targets.clone(),
        })?;
        // Keep the immutable target set (actual connected peers at submission).
        // Failed/unacknowledged targets are never counted as received or retried.
        let id = row.id.clone();
        self.pending.insert(
            id,
            Pending {
                row: row.clone(),
                body,
                until: Instant::now() + SEND_TIMEOUT,
                terminal: BTreeSet::new(),
                bindings: bindings.clone(),
            },
        );
        self.append(MessageView {
            sender: actor.to_owned(),
            row,
            targets: targets.clone(),
            confirmed: BTreeSet::new(),
        });
        let mut sends = JoinSet::new();
        for peer in targets {
            let Some(edge) = self.edges.get(&peer) else {
                continue;
            };
            let now = Instant::now();
            if !self.live(actor, now)
                || edge.target_binding().as_ref() != bindings.get(&peer)
                || !self.peer_live(&peer, &edge.peer_epoch, now)
            {
                continue;
            }
            if let Some(chat) = edge.chat.clone() {
                let Some(clock) = self.clock else {
                    continue;
                };
                let Some(view) = self.view.as_ref() else {
                    continue;
                };
                let Some(own) = view
                    .seat(actor)
                    .and_then(|s| clock.deadline(s.lease_expires_unix))
                else {
                    continue;
                };
                let Some(remote) = view
                    .seat(&peer)
                    .and_then(|s| clock.deadline(s.lease_expires_unix))
                else {
                    continue;
                };
                let until = own.min(remote).min(now + Duration::from_secs(2));
                let frame = frame.clone();
                sends.spawn(async move {
                    if Instant::now() >= until || chat.termination_observer().is_terminated() {
                        return;
                    }
                    let _ = tokio::time::timeout_at(
                        tokio::time::Instant::from_std(until),
                        chat.send_text(&frame),
                    )
                    .await;
                });
            }
        }
        while sends.join_next().await.is_some() {}
        Ok(Response::Queued)
    }
    /// Poll has no server clock. It can immediately remove authority, but may
    /// never extend a seat deadline or activate a newly observed epoch. Keep
    /// matching healthy edges and request an authenticated combined sync for
    /// new/changing seats.
    async fn apply_poll_view(&mut self, actor: &str, mut next: gc::View) -> bool {
        let now = Instant::now();
        let Some(old) = self.view.as_ref() else {
            return true;
        };
        if next.group != self.meta.group
            || next
                .seat(actor)
                .is_none_or(|s| s.epoch != self.meta.last_epoch)
        {
            self.clock = None;
            self.view = None;
            self.proof = None;
            self.disconnect().await;
            return true;
        }
        if next.revision < old.revision {
            self.clock = None;
            self.disconnect().await;
            return true;
        }
        let old = old.clone();
        let mut new_epoch = false;
        next.joined.retain_mut(|seat| match old.seat(&seat.member) {
            Some(previous)
                if previous.epoch == seat.epoch
                    && self.peer_live(&seat.member, &seat.epoch, now) =>
            {
                seat.lease_expires_unix = seat.lease_expires_unix.min(previous.lease_expires_unix);
                true
            }
            _ => {
                new_epoch = true;
                false
            }
        });
        let disconnected = self
            .edges
            .iter()
            .filter(|(member, e)| next.seat(member).is_none_or(|s| s.epoch != e.peer_epoch))
            .map(|(member, _)| member.clone())
            .collect::<Vec<_>>();
        for member in disconnected {
            if let Some(mut edge) = self.edges.remove(&member) {
                edge.close().await;
            }
        }
        if next.seat(actor).is_none() {
            self.clock = None;
            self.proof = None;
            self.view = None;
            self.disconnect().await;
            return true;
        }
        self.view = Some(next);
        new_epoch
    }
    fn retry_link(
        &mut self,
        actor: &str,
        member: &str,
        propose: bool,
        now: Instant,
    ) -> Result<(), String> {
        // Only the deterministic original initiator can request a new offer;
        // the other endpoint can explicitly reopen its receive wait, not
        // silently create any ordinary/private or unauthorized invitation.
        if actor == member || (actor < member) != propose || !self.live(actor, now) {
            return Err(UNAVAILABLE.into());
        }
        let edge = self
            .edges
            .get(member)
            .filter(|e| e.phase == Phase::Failed)
            .ok_or(UNAVAILABLE)?;
        if !self.peer_live(member, &edge.peer_epoch, now) {
            return Err(UNAVAILABLE.into());
        }
        let edge = self.edges.get_mut(member).ok_or(UNAVAILABLE)?;
        edge.phase = Phase::Waiting;
        edge.until = now + Duration::from_secs(120);
        Ok(())
    }
    fn status(
        &self,
        actor: &str,
        member: &str,
        online: &BTreeMap<String, bool>,
        now: Instant,
    ) -> MemberStatusView {
        let joined = self.live(actor, now);
        let outgoing = self
            .view
            .as_ref()
            .and_then(|v| v.outgoing.as_ref())
            .and_then(|r| r.iter().find(|o| o.member == member))
            .map(|o| o.state);
        let edge = self.edges.get(member);
        let peer_seat = self
            .view
            .as_ref()
            .and_then(|v| v.seat(member))
            .filter(|s| self.peer_live(member, &s.epoch, now));
        let status = if member == actor {
            if joined {
                MemberStatus::SelfJoined
            } else {
                MemberStatus::Offline
            }
        } else if joined
            && edge.is_some_and(|e| e.connected() && self.peer_live(member, &e.peer_epoch, now))
        {
            MemberStatus::Connected
        } else if let Some(s) = outgoing {
            match s {
                gc::State::Pending => {
                    if online.get(member) == Some(&true) {
                        MemberStatus::Pending
                    } else {
                        MemberStatus::PendingUnknown
                    }
                }
                gc::State::Rejected => MemberStatus::Rejected,
                gc::State::Revoked => MemberStatus::Revoked,
                gc::State::Expired => MemberStatus::Expired,
                gc::State::Unavailable => MemberStatus::Unavailable,
                gc::State::Accepted => {
                    if !joined || peer_seat.is_none() {
                        MemberStatus::Offline
                    } else if edge.is_some_and(|e| e.phase == Phase::Failed) {
                        MemberStatus::Failed
                    } else {
                        MemberStatus::Connecting
                    }
                }
                gc::State::Left => MemberStatus::Offline,
            }
        } else if joined && peer_seat.is_some() {
            if edge.is_some_and(|e| e.phase == Phase::Failed) {
                MemberStatus::Failed
            } else {
                MemberStatus::Connecting
            }
        } else {
            MemberStatus::Unknown
        };
        MemberStatusView {
            member: member.into(),
            status,
            revoke: joined && outgoing == Some(gc::State::Pending),
            retry: joined
                && status == MemberStatus::Failed
                && actor < member
                && edge.is_some_and(|e| self.peer_live(member, &e.peer_epoch, now)),
            wait_retry: joined
                && status == MemberStatus::Failed
                && actor > member
                && edge.is_some_and(|e| self.peer_live(member, &e.peer_epoch, now)),
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Wire {
    Say {
        room: String,
        nonce: String,
        text: String,
        targets: BTreeSet<String>,
    },
    Ack {
        room: String,
        id: MessageId,
    },
}
fn encode(value: &Wire) -> Result<String, String> {
    let s = serde_json::to_string(value).map_err(|_| UNAVAILABLE)?;
    if s.len() > MAX_TEXT_BYTES {
        return Err("群消息过长".into());
    }
    Ok(s)
}
fn message_id(store: &Archive, sender: &str, nonce: &str) -> MessageId {
    store.direct.group_message(&format!("user:{sender}"), nonce)
}
struct Ticket {
    room: ConversationId,
    peer: String,
    local_epoch: String,
    peer_epoch: String,
    attempt: u32,
    nonce: String,
    route: gc::Route,
    incoming: bool,
}
struct Prepared {
    chat: Arc<Chat>,
    events: mpsc::Receiver<surreal_ck_peer_transport::chat::Event>,
    raw: String,
}
struct Finished {
    ticket: Ticket,
    result: Result<Prepared, ()>,
}
async fn gather(
    ticket: Ticket,
    route: TransportRoute,
    stun: Vec<String>,
    offer: Option<String>,
) -> Finished {
    let result = async {
        let (chat, events) = Chat::new(!ticket.incoming, route, stun)
            .await
            .map_err(|_| ())?;
        let chat = Arc::new(chat);
        let raw = match offer {
            Some(offer) => chat.answer_json(&offer).await,
            None => chat.offer_json().await,
        };
        match raw {
            Ok(raw) => Ok(Prepared { chat, events, raw }),
            Err(_) => {
                let _ = chat.close().await;
                Err(())
            }
        }
    }
    .await;
    Finished { ticket, result }
}
struct CreateFlight {
    name: String,
    members: Vec<String>,
    nonce: String,
    proof: Option<gc::Proof>,
    deadline: Instant,
}
impl CreateFlight {
    fn new(name: String, members: Vec<String>, started: Instant) -> Result<Self, String> {
        Ok(Self {
            name,
            members,
            nonce: gc::random_id().map_err(|_| UNAVAILABLE)?,
            proof: Some(gc::Proof::new().map_err(|_| UNAVAILABLE)?),
            deadline: started + Duration::from_secs(59),
        })
    }
    fn expire(&mut self, now: Instant) {
        if now >= self.deadline {
            self.proof = None;
        }
    }
    fn recoverable(&self, now: Instant) -> bool {
        self.proof.is_some() && now < self.deadline
    }
    fn projection(&self, now: Instant) -> PendingCreateView {
        PendingCreateView {
            name: self.name.clone(),
            members: self.members.clone(),
            recoverable: self.recoverable(now),
        }
    }
}
// A successful server result is not an uncertain create/join. Hold its exact
// room and proof while local storage is unavailable. This recovery has no
// network operation: it may only open the original encrypted archive, before
// the original seat deadline. It never renews a seat while storage is blocked.
struct LocalGrant {
    view: gc::View,
    proof: Option<gc::Proof>,
    deadline: Instant,
    created: bool,
}
impl LocalGrant {
    fn new(view: gc::View, proof: gc::Proof, deadline: Instant, created: bool) -> Self {
        Self {
            view,
            proof: Some(proof),
            deadline,
            created,
        }
    }
    fn expire(&mut self, now: Instant) {
        if now >= self.deadline {
            self.proof = None;
        }
    }
    fn projection(&self, now: Instant) -> PendingLocalView {
        PendingLocalView {
            group: self.view.group.clone(),
            created: self.created,
            recoverable: self.proof.is_some() && now < self.deadline,
        }
    }
    async fn materialize(
        &mut self,
        database: &str,
        actor: &str,
        store: Archive,
    ) -> Result<Room, Issue> {
        self.expire(Instant::now());
        if self.proof.is_none() {
            return Err(Issue::History);
        }
        let epoch = self.view.seat(actor).ok_or(Issue::History)?.epoch.clone();
        let meta = Meta {
            database: database.into(),
            group: self.view.group.clone(),
            last_epoch: epoch,
            recorded_at: SystemTime::now(),
        };
        if Direct::group_v2(database, &store.direct.local, &meta.group.id).as_ref()
            != Some(&store.direct)
        {
            return Err(Issue::History);
        }
        let rows = store.group_restore(&meta).await.map_err(Issue::history)?;
        store
            .group_meta(meta.clone())
            .await
            .map_err(Issue::history)?;
        let activity = Some(store.activity().await.map_err(Issue::history)?);
        let messages = rows
            .into_iter()
            .map(|(row, b)| MessageView {
                sender: b.sender,
                row,
                targets: b.targets,
                confirmed: b.confirmed,
            })
            .collect();
        // A slow/blocked key vault must not revive an expired authorization.
        self.expire(Instant::now());
        let proof = self.proof.take().ok_or(Issue::History)?;
        Ok(Room {
            meta,
            store,
            proof: Some(proof),
            view: Some(self.view.clone()),
            clock: None,
            initial_deadline: Some(self.deadline),
            edges: BTreeMap::new(),
            activity,
            messages,
            pending: BTreeMap::new(),
            locally_left: false,
        })
    }
}
struct Hub {
    authority: Arc<AtomicBool>,
    generation: u64,
    session: Arc<Session>,
    slug: String,
    directory: Vec<String>,
    tracked: Vec<String>,
    actor: String,
    database: String,
    connection: Option<gc::Connection>,
    state: Snapshot,
    rooms: BTreeMap<ConversationId, Room>,
    history_loaded: bool,
    history_failed: bool,
    sync_budget: Budget,
    poll_budget: Budget,
    sdp_budget: Budget,
    next_sync: Instant,
    next_connect: Instant,
    poll_cursor: usize,
    tasks: JoinSet<Finished>,
    ice: Option<IceServers>,
    ice_requested: Option<Instant>,
    // A lost create receipt is retried only on another explicit click of the same request.
    create_flight: Option<CreateFlight>,
    join_flights: BTreeMap<String, (gc::Group, String, gc::Proof, Instant, Option<String>)>,
    local_grants: BTreeMap<String, LocalGrant>,
    invite_deadlines: BTreeMap<String, Instant>,
    online_deadline: Option<Instant>,
    reinvite_capability: ri::Capability,
    reinvite_clock: Option<gc::Clock>,
    reinvite_server_unix: u64,
    reinvite_read: u64,
    reinvite_incoming: BTreeMap<String, wire128::InviteV2>,
    reinvite_outgoing: BTreeMap<String, wire128::ViewV2>,
    reinvite_flights: BTreeMap<(String, String), InviteFlight>,
}
impl Hub {
    fn new(
        session: Arc<Session>,
        slug: String,
        members: Vec<MemberChoice>,
        authority: Arc<AtomicBool>,
        generation: u64,
    ) -> Self {
        let mut directory = members
            .iter()
            .filter(|m| !m.pending)
            .filter_map(|m| gc::member_key(&m.id).map(str::to_owned))
            .collect::<Vec<_>>();
        directory.sort();
        directory.dedup();
        let now = Instant::now();
        Self {
            authority,
            generation,
            session,
            slug,
            directory,
            tracked: Vec::new(),
            actor: String::new(),
            database: String::new(),
            connection: None,
            state: Snapshot::default(),
            rooms: BTreeMap::new(),
            history_loaded: false,
            history_failed: false,
            sync_budget: Budget::default(),
            poll_budget: Budget::default(),
            sdp_budget: Budget::default(),
            next_sync: now,
            next_connect: now,
            poll_cursor: 0,
            tasks: JoinSet::new(),
            ice: None,
            ice_requested: None,
            create_flight: None,
            join_flights: BTreeMap::new(),
            local_grants: BTreeMap::new(),
            invite_deadlines: BTreeMap::new(),
            online_deadline: None,
            reinvite_capability: ri::Capability::Unknown,
            reinvite_clock: None,
            reinvite_server_unix: 0,
            reinvite_read: 0,
            reinvite_incoming: BTreeMap::new(),
            reinvite_outgoing: BTreeMap::new(),
            reinvite_flights: BTreeMap::new(),
        }
    }
    fn clear_invitation_reads(&mut self) {
        self.reinvite_clock = None;
        self.reinvite_incoming.clear();
        self.reinvite_outgoing.clear();
    }
    fn connection(&mut self) -> Result<&mut gc::Connection, String> {
        self.connection.as_mut().ok_or_else(|| UNAVAILABLE.into())
    }
    fn available(&self) -> bool {
        self.authority.load(Ordering::Acquire)
            && control_available(
                self.state.availability,
                self.session.ensure_current().is_ok(),
                self.connection
                    .as_ref()
                    .is_some_and(|connection| connection.ensure_current().is_ok()),
            )
    }
    fn active_count(&self) -> usize {
        self.rooms.values().filter(|r| r.proof.is_some()).count()
            + self.join_flights.len()
            + self.local_grants.len()
    }
    fn advise(&mut self, error: gc::Error) {
        self.state.issue = Some(match error {
            gc::Error::Denied => Issue::Denied,
            gc::Error::ReadOnly => Issue::ReadOnly,
            gc::Error::Conflict => Issue::Conflict,
            gc::Error::RateLimited => Issue::RateLimited,
            gc::Error::RejectionAckRequired => Issue::RejectionAckRequired,
            gc::Error::Uncertain => Issue::Uncertain,
            gc::Error::RoomUnavailable => Issue::RoomUnavailable,
            _ => Issue::Connection,
        });
        self.state.error = Some(
            match error {
                gc::Error::Denied => "群聊操作未获授权。请核对工作区和成员身份。",
                gc::Error::ReadOnly => "当前工作区为只读，不能创建、加入或续租群聊。",
                gc::Error::Conflict => "群聊状态已变化，请刷新确认，不会自动再次操作。",
                gc::Error::RateLimited => "群聊请求较多，请稍后再试。",
                gc::Error::RejectionAckRequired => "对方曾拒绝本群邀请，请刷新并明确确认后再邀请。",
                gc::Error::Uncertain => "操作结果尚未确认，请先刷新状态，不会自动重发。",
                gc::Error::RoomUnavailable => "群聊或邀请已失效；请确认是否需要重新加入或另建群。",
                _ => UNAVAILABLE,
            }
            .into(),
        );
        if matches!(
            error,
            gc::Error::Closed
                | gc::Error::Uncertain
                | gc::Error::Denied
                | gc::Error::ReadOnly
                | gc::Error::Binding
        ) {
            self.state.availability = Availability::Failed;
            self.state.online.clear();
            self.state.invites.clear();
            self.online_deadline = None;
            self.invite_deadlines.clear();
            self.clear_invitation_reads();
            self.reinvite_capability = ri::Capability::Unknown;
            self.connection = None;
            self.next_connect = Instant::now()
                + Duration::from_secs(
                    if matches!(error, gc::Error::Closed | gc::Error::Uncertain) {
                        5
                    } else {
                        30
                    },
                );
        }
    }
    async fn connect(&mut self) {
        if self.connection.is_some()
            || Instant::now() < self.next_connect
            || self.state.availability == Availability::Unsupported
        {
            return;
        }
        self.next_connect = Instant::now() + Duration::from_secs(15);
        let Ok((client, config)) = configured() else {
            self.state.availability = Availability::Failed;
            self.state.error = Some(UNAVAILABLE.into());
            return;
        };
        match gc::Connection::connect(&client, self.session.clone(), &config, &self.slug).await {
            Ok(mut c) => {
                if (!self.actor.is_empty() && self.actor != c.actor())
                    || (!self.database.is_empty() && self.database != c.database())
                {
                    self.state.availability = Availability::Failed;
                    self.state.error = Some("群聊成员身份已变化，请退出后重新连接。".into());
                    self.state.issue = Some(Issue::IdentityChanged);
                    return;
                }
                self.actor = c.actor().to_owned();
                self.database = c.database().to_owned();
                self.state.local = format!("user:{}", self.actor);
                match c.capability().await {
                    Ok(gc::Capability::Unsupported) => {
                        self.reinvite_capability = ri::Capability::Legacy;
                        self.state.availability = Availability::Unsupported;
                        self.state.error = None;
                        self.state.issue = None;
                    }
                    Ok(gc::Capability::Supported) => {
                        // Dedicated 128 probe. Failed/denied/unknown is not a legacy response.
                        self.reinvite_capability = match c.reinvite_capability().await {
                            Ok(gc::Capability::Supported) => ri::Capability::from_probe(
                                ri::Probe::Value("group_control_reinvite_v1"),
                            ),
                            Ok(gc::Capability::Unsupported) => {
                                ri::Capability::from_probe(ri::Probe::ConfirmedAbsent)
                            }
                            Err(error) => {
                                if c.ensure_current().is_err() || error == gc::Error::ReadOnly {
                                    self.advise(error);
                                    return;
                                }
                                ri::Capability::from_probe(ri::Probe::Failed)
                            }
                        };
                        self.connection = Some(c);
                        self.next_sync = Instant::now();
                        self.state.availability = Availability::Checking;
                    }
                    Err(error) => {
                        self.state.availability = Availability::Failed;
                        self.advise(error);
                    }
                }
            }
            Err(error) => {
                self.state.availability = Availability::Failed;
                self.advise(error);
            }
        }
    }
    fn page_count(&self) -> usize {
        self.directory.len().div_ceil(93).max(1)
    }
    fn current_members(&self) -> Vec<String> {
        let mut members = self
            .directory
            .iter()
            .skip(self.state.page * 93)
            .take(93)
            .cloned()
            .collect::<BTreeSet<_>>();
        members.extend(self.tracked.iter().cloned());
        members.into_iter().collect()
    }
    async fn restore_history(&mut self) {
        if self.history_loaded || self.history_failed {
            return;
        }
        let result = async {
            let root = crate::startup::private_data_dir().ok_or(Issue::History)?;
            let metas = group_v2::catalog(
                &root,
                self.session.subject(),
                &self.database,
                &self.state.local,
            )
            .await
            .map_err(Issue::history)?;
            for meta in metas {
                let direct = Direct::group_v2(&self.database, &self.state.local, &meta.group.id)
                    .ok_or(Issue::History)?;
                let cid = direct.conversation.clone();
                if self.rooms.contains_key(&cid) {
                    continue;
                }
                let store = Archive::new(&root, self.session.subject(), direct);
                let messages = store
                    .group_restore(&meta)
                    .await
                    .map_err(Issue::history)?
                    .into_iter()
                    .map(|(row, b)| MessageView {
                        sender: b.sender,
                        row,
                        targets: b.targets,
                        confirmed: b.confirmed,
                    })
                    .collect();
                let activity = Some(store.activity().await.map_err(Issue::history)?);
                self.rooms.insert(
                    cid,
                    Room {
                        meta,
                        store,
                        proof: None,
                        view: None,
                        clock: None,
                        initial_deadline: None,
                        edges: BTreeMap::new(),
                        activity,
                        messages,
                        pending: BTreeMap::new(),
                        locally_left: false,
                    },
                );
            }
            Ok::<(), Issue>(())
        }
        .await;
        if let Err(issue) = result {
            self.history_failed = true;
            self.state.history = LocalHistory::Failed;
            self.state.error = Some(HISTORY.into());
            self.state.issue = Some(issue);
        } else {
            self.history_loaded = true;
            self.state.history = LocalHistory::Ready;
        }
    }
    async fn record_grant(
        &mut self,
        view: gc::View,
        proof: gc::Proof,
        deadline: Instant,
        created: bool,
    ) -> Result<ConversationId, String> {
        let id = view.group.id.clone();
        if self.local_grants.contains_key(&id) {
            return Err(UNAVAILABLE.into());
        }
        self.local_grants
            .insert(id.clone(), LocalGrant::new(view, proof, deadline, created));
        self.state.invites.retain(|invite| invite.group.id != id);
        self.recover_local(&id).await
    }
    async fn recover_local(&mut self, id: &str) -> Result<ConversationId, String> {
        if !self.authority.load(Ordering::Acquire) {
            return Err(UNAVAILABLE.into());
        }
        let grant = self.local_grants.get_mut(id).ok_or(UNAVAILABLE)?;
        // Do not consume the proof on any local failure. A later click may
        // try the same local archive, never a create/join RPC.
        let prepared = async {
            let direct =
                Direct::group_v2(&self.database, &self.state.local, id).ok_or(Issue::History)?;
            let root = crate::startup::private_data_dir().ok_or(Issue::History)?;
            let store = Archive::new(&root, self.session.subject(), direct);
            grant.materialize(&self.database, &self.actor, store).await
        }
        .await;
        let room = match prepared {
            Ok(room) => room,
            Err(issue) => {
                grant.expire(Instant::now());
                let expired = grant.proof.is_none();
                self.state.error = Some(if expired {
                    "群聊操作已获服务器确认，但原席位已失效；不会自动新建或加入。请明确放弃后再操作。"
                } else {
                    "群聊操作已获服务器确认，但本机加密记录未能打开或保存。请重试本机记录；不会再次发送创建或加入请求。"
                }.into());
                self.state.issue = Some(if expired { Issue::History } else { issue });
                return Err(self.state.error.clone().ok_or(UNAVAILABLE)?);
            }
        };
        let cid = room.store.direct.conversation.clone();
        self.local_grants.remove(id);
        if let Some(mut old) = self.rooms.remove(&cid) {
            old.disconnect().await;
        }
        self.rooms.insert(cid.clone(), room);
        // Only the next real sync can authorize transport; the local success
        // alone has no clock and cannot send.
        self.next_sync = Instant::now();
        if self
            .state
            .issue
            .is_some_and(|issue| issue.is_history() || issue == Issue::Uncertain)
        {
            self.state.issue = None;
            self.state.error = None;
        }
        Ok(cid)
    }
    async fn sync(&mut self) {
        let now = Instant::now();
        if self.connection.is_none() || now < self.next_sync {
            return;
        }
        if !self
            .sync_budget
            .take(now, 6, Duration::from_secs(30), Duration::from_secs(2))
        {
            return;
        }
        self.next_sync = now + Duration::from_secs(30);
        let members = self.current_members();
        for room in self.rooms.values_mut() {
            if room.initial_deadline.is_some_and(|d| now >= d) {
                room.initial_deadline = None;
                room.proof = None;
                room.view = None;
            }
        }
        let rooms = self
            .rooms
            .values()
            .filter_map(|r| r.proof.as_ref().map(|p| (r.meta.group.id.as_str(), p)))
            .chain(
                self.join_flights
                    .iter()
                    .map(|(id, (_, _, proof, _, _))| (id.as_str(), proof)),
            )
            .collect::<Vec<_>>();
        let Some(connection) = self.connection.as_mut() else {
            return;
        };
        let result = if self.reinvite_capability == ri::Capability::Reinvite {
            connection
                .sync_v2(&members, &rooms)
                .await
                .map(|(v, clock)| (v.legacy(), clock, Some(v)))
        } else {
            connection
                .sync(&members, &rooms)
                .await
                .map(|(v, clock)| (v, clock, None))
        };
        match result {
            Ok((snapshot, clock, versioned)) => {
                self.state.availability = Availability::Supported;
                self.clear_invitation_reads();
                self.reinvite_read = self.reinvite_read.saturating_add(1);
                if let Some(v2) = versioned {
                    self.reinvite_clock = Some(clock);
                    self.reinvite_server_unix = v2.server_unix;
                    self.reinvite_incoming = v2
                        .invites
                        .into_iter()
                        .map(|i| (i.group.id.clone(), i))
                        .collect();
                    self.reinvite_outgoing = v2
                        .groups
                        .into_iter()
                        .filter_map(|g| match g {
                            wire128::GroupStatusV2::View(v) if v.group.creator == self.actor => {
                                Some((v.group.id.clone(), v))
                            }
                            _ => None,
                        })
                        .collect();
                    // An unresolved same-generation request is never assumed to have failed.
                    self.reinvite_flights.retain(|(room, member), flight| {
                        flight.unresolved(
                            self.reinvite_outgoing
                                .get(room)
                                .and_then(|v| v.outgoing(member)),
                        )
                    });
                }
                self.online_deadline = clock.deadline(snapshot.server_unix.saturating_add(30));
                self.state.online = snapshot
                    .presence
                    .into_iter()
                    .map(|p| (p.member, p.online))
                    .collect();
                self.invite_deadlines = snapshot
                    .invites
                    .iter()
                    .filter_map(|i| {
                        clock
                            .deadline(i.expires_unix)
                            .map(|d| (i.group.id.clone(), d))
                    })
                    .collect();
                self.state.invites = snapshot.invites;
                if matches!(self.state.issue, None | Some(Issue::Connection)) {
                    self.state.error = None;
                    self.state.issue = None;
                }
                // A join which lost its response already had an explicit user click.
                // Reconcile by reading the exact retained proof; never replay a write.
                let mut recovered = Vec::new();
                for group in snapshot.groups {
                    let id = group.id().to_owned();
                    if self.join_flights.contains_key(&id) {
                        if let gc::GroupStatus::View(view) = group
                            && let Some((expected, _, proof, original_deadline, _)) =
                                self.join_flights.remove(&id)
                        {
                            if view.group == expected {
                                let deadline = view
                                    .seat(&self.actor)
                                    .and_then(|seat| clock.deadline(seat.lease_expires_unix))
                                    .map_or(Instant::now(), |d| d.min(original_deadline));
                                recovered.push((view, proof, deadline));
                            } else {
                                self.state.error = Some(UNAVAILABLE.into());
                            }
                        }
                        continue;
                    }
                    let Some(room) = self.rooms.values_mut().find(|r| r.meta.group.id == id) else {
                        continue;
                    };
                    match group {
                        gc::GroupStatus::View(view)
                            if view.group == room.meta.group
                                && view
                                    .seat(&self.actor)
                                    .is_some_and(|s| s.epoch == room.meta.last_epoch) =>
                        {
                            room.clock = Some(clock);
                            room.initial_deadline = None;
                            room.view = Some(view);
                            if let Some(until) = clock.deadline(
                                room.view
                                    .as_ref()
                                    .unwrap()
                                    .seat(&self.actor)
                                    .unwrap()
                                    .lease_expires_unix,
                            ) {
                                // Request near half the actual returned lease, not
                                // a local-time 60s from a late response.
                                self.next_sync = self
                                    .next_sync
                                    .min(until.checked_sub(Duration::from_secs(27)).unwrap_or(now));
                            }
                        }
                        _ => {
                            room.proof = None;
                            room.clock = None;
                            room.initial_deadline = None;
                            room.view = None;
                            room.disconnect().await;
                        }
                    }
                }
                for (view, proof, deadline) in recovered {
                    if let Err(error) = self.record_grant(view, proof, deadline, false).await {
                        self.state.error = Some(error);
                    } else if self.join_flights.is_empty()
                        && self.create_flight.is_none()
                        && self.state.issue == Some(Issue::Uncertain)
                    {
                        self.state.error = None;
                        self.state.issue = None;
                    }
                }
                // Passive presence must not prompt the OS key vault at login.
                // The group panel opens local history explicitly, and create/
                // join authorize their own archive before any transport.
            }
            Err(error) => {
                self.state.availability = Availability::Failed;
                self.state.online.clear();
                self.state.invites.clear();
                self.online_deadline = None;
                self.invite_deadlines.clear();
                self.clear_invitation_reads();
                self.advise(error);
                self.next_sync = now + Duration::from_secs(10);
            }
        }
    }
    async fn refresh_ice(&mut self) {
        if self.ice.as_ref().is_some_and(|v| {
            v.expires_at
                .duration_since(SystemTime::now())
                .is_ok_and(|d| d > Duration::from_secs(30))
        }) {
            return;
        }
        if self
            .ice_requested
            .is_some_and(|v| v.elapsed() < Duration::from_secs(30))
        {
            return;
        }
        self.ice_requested = Some(Instant::now());
        if let Ok((client, _)) = configured() {
            self.ice = tokio::time::timeout(
                Duration::from_secs(5),
                client.meeting_ice_servers(&self.session),
            )
            .await
            .ok()
            .and_then(Result::ok);
        }
    }
    fn transport_route(&self, route: gc::Route) -> Option<(TransportRoute, Vec<String>)> {
        let valid = self.ice.as_ref().filter(|v| {
            v.expires_at
                .duration_since(SystemTime::now())
                .is_ok_and(|d| d > Duration::from_secs(15))
        });
        if route == gc::Route::Direct {
            let stun = valid
                .into_iter()
                .flat_map(|v| v.ice_servers.iter())
                .filter(|s| s.username.is_none())
                .flat_map(|s| s.urls.iter().cloned())
                .collect();
            return Some((TransportRoute::Direct, stun));
        }
        for server in &valid?.ice_servers {
            if let (Some(u), Some(p)) = (&server.username, &server.credential) {
                return Some((
                    TransportRoute::RelayFallback {
                        urls: server.urls.clone(),
                        username: u.as_str().into(),
                        credential: p.as_str().into(),
                    },
                    Vec::new(),
                ));
            }
        }
        None
    }
    async fn expire_edges(&mut self) {
        let now = Instant::now();
        self.join_flights
            .retain(|_, (_, _, _, deadline, _)| now < *deadline);
        for grant in self.local_grants.values_mut() {
            grant.expire(now);
        }
        if let Some(flight) = self.create_flight.as_mut() {
            let was_recoverable = flight.proof.is_some();
            flight.expire(now);
            if was_recoverable && !flight.recoverable(now) {
                self.state.issue = Some(Issue::CreateUnrecoverable);
                self.state.error = Some(
                    "上次创建已不能继续核对；可能已创建的群不会自动撤回。请明确放弃后再新建。"
                        .into(),
                );
            }
        }
        for room in self.rooms.values_mut() {
            if room.initial_deadline.is_some_and(|d| now >= d) {
                room.initial_deadline = None;
                room.proof = None;
                room.view = None;
            }
            if !room.live(&self.actor, now) {
                room.disconnect().await;
                if room.clock.is_some() {
                    room.clock = None;
                    room.proof = None;
                    room.view = None;
                }
                continue;
            }
            let stale = room
                .edges
                .iter()
                .filter(|(p, e)| !room.peer_live(p, &e.peer_epoch, now))
                .map(|(p, _)| p.clone())
                .collect::<Vec<_>>();
            for p in stale {
                if let Some(mut e) = room.edges.remove(&p) {
                    e.close().await;
                }
            }
            let seats = room
                .view
                .as_ref()
                .map(|v| v.joined.clone())
                .unwrap_or_default();
            for seat in seats {
                if seat.member == self.actor || !room.peer_live(&seat.member, &seat.epoch, now) {
                    continue;
                }
                room.edges
                    .entry(seat.member)
                    .or_insert_with(|| Edge::waiting(seat.epoch, now));
            }
            for (peer, edge) in &mut room.edges {
                let terminated = edge
                    .chat
                    .as_ref()
                    .is_some_and(|c| c.termination_observer().is_terminated());
                if edge.phase != Phase::Failed
                    && (terminated || (edge.phase != Phase::Connected && now >= edge.until))
                {
                    edge.close().await;
                    if self.actor.as_str() < peer.as_str()
                        && edge.posted
                        && edge.route == gc::Route::Direct
                    {
                        edge.phase = Phase::Waiting;
                        edge.route = gc::Route::Relay;
                        edge.until = now + Duration::from_secs(45);
                    } else if self.actor.as_str() > peer.as_str()
                        && edge.route == gc::Route::Direct
                        && edge.attempt > 0
                    {
                        edge.phase = Phase::Waiting;
                        edge.until = now + Duration::from_secs(45);
                        edge.route = gc::Route::Relay;
                    } else {
                        edge.phase = Phase::Failed;
                    }
                }
            }
        }
    }
    fn negotiating_work(&self) -> usize {
        self.rooms
            .values()
            .flat_map(|r| r.edges.values())
            .filter(|e| matches!(e.phase, Phase::Gathering | Phase::Prepared))
            .count()
    }
    async fn start_offer(&mut self) {
        if !self.available() || self.tasks.len() >= 8 || self.negotiating_work() >= 8 {
            return;
        }
        let now = Instant::now();
        let pick = self.rooms.iter().find_map(|(id, r)| {
            if !r.live(&self.actor, now) {
                return None;
            }
            r.edges
                .iter()
                .find(|(p, e)| self.actor.as_str() < p.as_str() && e.phase == Phase::Waiting)
                .map(|(p, e)| (id.clone(), p.clone(), e.route))
        });
        let Some((id, peer, route)) = pick else {
            return;
        };
        self.refresh_ice().await;
        let transport = self.transport_route(route);
        let Some(room) = self.rooms.get_mut(&id) else {
            return;
        };
        let Some(local_epoch) = room.local_epoch(&self.actor).map(str::to_owned) else {
            return;
        };
        if !room.live(&self.actor, Instant::now()) {
            return;
        }
        if room
            .edges
            .get(&peer)
            .is_none_or(|e| !room.peer_live(&peer, &e.peer_epoch, Instant::now()))
        {
            return;
        }
        let Some(edge) = room.edges.get_mut(&peer) else {
            return;
        };
        let Some((transport, stun)) = transport else {
            edge.phase = Phase::Failed;
            return;
        };
        let Some(attempt) = edge.attempt.checked_add(1) else {
            edge.phase = Phase::Failed;
            return;
        };
        let Ok(nonce) = gc::random_id() else {
            edge.phase = Phase::Failed;
            return;
        };
        edge.attempt = attempt;
        edge.nonce = nonce.clone();
        edge.phase = Phase::Gathering;
        edge.posted = false;
        edge.until = Instant::now() + Duration::from_secs(20);
        let ticket = Ticket {
            room: id,
            peer,
            local_epoch,
            peer_epoch: edge.peer_epoch.clone(),
            attempt,
            nonce,
            route,
            incoming: false,
        };
        self.tasks.spawn(gather(ticket, transport, stun, None));
    }
    async fn complete(&mut self, finished: Finished) {
        let Finished { ticket: t, result } = finished;
        let now = Instant::now();
        let valid = self.rooms.get(&t.room).is_some_and(|r| {
            r.live(&self.actor, now)
                && r.local_epoch(&self.actor) == Some(&t.local_epoch)
                && r.peer_live(&t.peer, &t.peer_epoch, now)
                && r.edges.get(&t.peer).is_some_and(|e| {
                    e.phase == Phase::Gathering
                        && e.attempt == t.attempt
                        && e.nonce == t.nonce
                        && e.route == t.route
                })
        });
        if !valid {
            if let Ok(p) = result {
                let _ = p.chat.close().await;
            }
            return;
        }
        let edge = self
            .rooms
            .get_mut(&t.room)
            .unwrap()
            .edges
            .get_mut(&t.peer)
            .unwrap();
        match result {
            Ok(p) => {
                if !t.incoming {
                    edge.offer_hash = gc::data_sdp_hash(&p.raw, "offer").ok();
                }
                if edge.offer_hash.is_none() {
                    let _ = p.chat.close().await;
                    edge.phase = Phase::Failed;
                    return;
                }
                edge.chat = Some(p.chat);
                edge.events = Some(p.events);
                edge.raw = Some(p.raw);
                edge.phase = Phase::Prepared;
                edge.until = now + Duration::from_secs(15);
            }
            Err(_) => {
                if t.incoming && t.route == gc::Route::Direct {
                    edge.phase = Phase::Waiting;
                    edge.route = gc::Route::Relay;
                    edge.until = now + Duration::from_secs(45);
                } else {
                    edge.phase = Phase::Failed;
                }
            }
        }
    }
    async fn post_one(&mut self) {
        if !self.available() {
            return;
        }
        let now = Instant::now();
        let pick = self.rooms.iter().find_map(|(id, r)| {
            if r.live(&self.actor, now) {
                r.edges
                    .iter()
                    .find(|(p, e)| e.phase == Phase::Prepared && r.peer_live(p, &e.peer_epoch, now))
                    .map(|(p, _)| (id.clone(), p.clone()))
            } else {
                None
            }
        });
        let Some((id, peer)) = pick else {
            return;
        };
        // Shared actor budget: no burst from seven peers or concurrent groups.
        if !self
            .sdp_budget
            .take(now, 12, Duration::from_secs(10), Duration::from_millis(950))
        {
            return;
        }
        let edge = self.rooms[&id].edges.get(&peer).unwrap();
        let outgoing = self.actor.as_str() < peer.as_str();
        let room = &self.rooms[&id];
        let Some(proof) = room.proof.as_ref() else {
            return;
        };
        let Some(raw) = edge.raw.as_deref() else {
            return;
        };
        let post = gc::Post {
            peer_epoch: &edge.peer_epoch,
            attempt: edge.attempt,
            nonce: &edge.nonce,
            route: outgoing.then_some(edge.route),
            sdp: raw,
            offer_hash: if outgoing {
                None
            } else {
                edge.offer_hash.as_deref()
            },
        };
        let Some(connection) = self.connection.as_mut() else {
            return;
        };
        let result = connection.post(&room.meta.group.id, proof, post).await;
        let e = self
            .rooms
            .get_mut(&id)
            .unwrap()
            .edges
            .get_mut(&peer)
            .unwrap();
        match result {
            Ok(()) => {
                e.posted = true;
                e.raw = None;
                e.phase = if outgoing {
                    Phase::AwaitAnswer
                } else {
                    Phase::AwaitOpen
                };
                e.until = now + Duration::from_secs(29);
            }
            Err(error) => {
                // A possibly committed SDP must never be automatically replayed.
                e.close().await;
                if !outgoing && e.route == gc::Route::Direct {
                    e.phase = Phase::Waiting;
                    e.route = gc::Route::Relay;
                    e.until = Instant::now() + Duration::from_secs(45);
                } else {
                    e.phase = Phase::Failed;
                }
                self.advise(error);
            }
        }
    }
    async fn poll_one(&mut self) {
        if !self.available() {
            return;
        }
        let now = Instant::now();
        let ids = self
            .rooms
            .iter()
            .filter(|(_, r)| {
                r.live(&self.actor, now)
                    && r.edges.values().any(|e| {
                        matches!(
                            e.phase,
                            Phase::Waiting
                                | Phase::Gathering
                                | Phase::Prepared
                                | Phase::AwaitAnswer
                                | Phase::AwaitOpen
                        )
                    })
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        if ids.is_empty()
            || !self
                .poll_budget
                .take(now, 12, Duration::from_secs(10), Duration::from_millis(950))
        {
            return;
        }
        let id = ids[self.poll_cursor % ids.len()].clone();
        self.poll_cursor = self.poll_cursor.wrapping_add(1);
        let room = &self.rooms[&id];
        let Some(proof) = room.proof.as_ref() else {
            return;
        };
        let Some(connection) = self.connection.as_mut() else {
            return;
        };
        match connection.poll(&room.meta.group.id, proof).await {
            Ok(poll) => {
                // Poll does not carry server_unix: never extend any seat
                // deadline from it. New epochs require the combined sync.
                let room = self.rooms.get_mut(&id).unwrap();
                if room.apply_poll_view(&self.actor, poll.group).await {
                    self.next_sync = Instant::now();
                }
                for signal in poll.signals {
                    self.signal(&id, signal).await;
                }
            }
            Err(error) => {
                // The failed room cannot use a stale control snapshot. No
                // other room or healthy independent private lane is removed.
                if let Some(room) = self.rooms.get_mut(&id) {
                    room.clock = None;
                    if error == gc::Error::RoomUnavailable {
                        room.proof = None;
                        room.view = None;
                    }
                    room.disconnect().await;
                }
                self.advise(error);
                self.next_sync = Instant::now();
            }
        }
    }
    async fn signal(&mut self, id: &ConversationId, s: gc::Signal) {
        let now = Instant::now();
        let peer = if s.sender == self.actor {
            s.recipient.clone()
        } else {
            s.sender.clone()
        };
        let Some(room) = self.rooms.get(id) else {
            return;
        };
        let epoch = if s.sender == self.actor {
            &s.recipient_epoch
        } else {
            &s.sender_epoch
        };
        if !room.live(&self.actor, now)
            || !room.peer_live(&peer, epoch, now)
            || room
                .clock
                .and_then(|c| c.deadline(s.expires_unix))
                .is_none_or(|d| now >= d)
        {
            return;
        }
        if s.sender == self.actor {
            let Some(answer) = s.answer else {
                return;
            };
            let Some(e) = self.rooms.get_mut(id).unwrap().edges.get_mut(&peer) else {
                return;
            };
            if e.phase != Phase::AwaitAnswer
                || e.attempt != s.attempt
                || e.nonce != s.nonce
                || e.route != s.route
                || e.peer_epoch != *epoch
                || e.offer_hash.as_deref() != Some(s.offer_hash.as_str())
            {
                return;
            }
            let Some(chat) = e.chat.clone() else {
                return;
            };
            if tokio::time::timeout(Duration::from_secs(3), chat.accept_answer_json(&answer))
                .await
                .is_ok_and(|r| r.is_ok())
            {
                e.phase = Phase::AwaitOpen;
            } else {
                e.close().await;
                if e.posted && e.route == gc::Route::Direct {
                    e.phase = Phase::Waiting;
                    e.route = gc::Route::Relay;
                    e.until = Instant::now() + Duration::from_secs(45);
                } else {
                    e.phase = Phase::Failed;
                }
            }
            return;
        }
        if self.tasks.len() >= 8 || self.negotiating_work() >= 8 {
            return;
        }
        let Some(offer) = s.offer else {
            return;
        };
        let Some(e) = room.edges.get(&peer) else {
            return;
        };
        if s.attempt <= e.attempt {
            return;
        }
        self.refresh_ice().await;
        let transport = self.transport_route(s.route);
        let Some(room) = self.rooms.get_mut(id) else {
            return;
        };
        if !room.live(&self.actor, Instant::now()) || !room.peer_live(&peer, epoch, Instant::now())
        {
            return;
        }
        let Some(e) = room.edges.get_mut(&peer) else {
            return;
        };
        if s.attempt <= e.attempt {
            return;
        }
        e.close().await;
        e.attempt = s.attempt;
        e.nonce = s.nonce.clone();
        e.route = s.route;
        e.offer_hash = Some(s.offer_hash);
        let Some((route, stun)) = transport else {
            e.phase = Phase::Failed;
            return;
        };
        e.phase = Phase::Gathering;
        e.posted = false;
        e.until = now + Duration::from_secs(20);
        let ticket = Ticket {
            room: id.clone(),
            peer,
            local_epoch: s.recipient_epoch,
            peer_epoch: s.sender_epoch,
            attempt: s.attempt,
            nonce: s.nonce,
            route: s.route,
            incoming: true,
        };
        self.tasks.spawn(gather(ticket, route, stun, Some(offer)));
    }
    async fn receive_events(&mut self) {
        let mut frames = Vec::new();
        let now = Instant::now();
        for (id, room) in &mut self.rooms {
            if !room.live(&self.actor, now) {
                continue;
            }
            for (peer, edge) in &mut room.edges {
                if !room
                    .clock
                    .and_then(|c| {
                        room.view
                            .as_ref()?
                            .seat(peer)
                            .filter(|s| s.epoch == edge.peer_epoch)
                            .and_then(|s| c.deadline(s.lease_expires_unix))
                    })
                    .is_some_and(|d| now < d)
                {
                    continue;
                }
                if let Some(events) = &mut edge.events {
                    for _ in 0..16 {
                        let Ok(event) = events.try_recv() else {
                            break;
                        };
                        match event {
                            surreal_ck_peer_transport::chat::Event::Open
                                if edge.posted
                                    && matches!(
                                        edge.phase,
                                        Phase::AwaitOpen | Phase::AwaitAnswer
                                    ) =>
                            {
                                edge.phase = Phase::Connected;
                            }
                            surreal_ck_peer_transport::chat::Event::Text(frame)
                                if edge.phase == Phase::Connected =>
                            {
                                if let Some(chat) = edge
                                    .chat
                                    .as_ref()
                                    .filter(|c| !c.termination_observer().is_terminated())
                                {
                                    frames.push((
                                        id.clone(),
                                        peer.clone(),
                                        TargetBinding {
                                            peer_epoch: edge.peer_epoch.clone(),
                                            attempt: edge.attempt,
                                            nonce: edge.nonce.clone(),
                                            transport_generation: chat.connection_epoch(),
                                        },
                                        frame,
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        if !self.available() {
            return;
        }
        for (id, peer, binding, frame) in frames {
            self.frame(&id, &peer, &binding, &frame).await;
        }
    }
    async fn frame(
        &mut self,
        id: &ConversationId,
        peer: &str,
        binding: &TargetBinding,
        frame: &str,
    ) {
        if !self.available() {
            return;
        }
        let Some(room) = self.rooms.get_mut(id) else {
            return;
        };
        if let Err(error) = room.handle_frame(&self.actor, peer, binding, frame).await {
            self.state.error = Some(error);
        }
    }
    async fn finish_pending(room: &mut Room, id: &MessageId) -> bool {
        let Some(mut pending) = room.pending.remove(id) else {
            return true;
        };
        let confirmed = pending.body.confirmed.clone();
        let targets = pending.body.targets.clone();
        if !confirmed.is_empty()
            && let Ok((row, activity)) = room
                .store
                .group_ack(&room.meta, pending.row.clone(), pending.body)
                .await
        {
            room.activity = Some(activity);
            room.append(MessageView {
                sender: room.store.direct.local.trim_start_matches("user:").into(),
                row,
                targets,
                confirmed,
            });
            return true;
        }
        pending.row.delivery = Delivery::Failed;
        let preserved = confirmed.is_empty();
        room.append(MessageView {
            sender: room.store.direct.local.trim_start_matches("user:").into(),
            row: pending.row,
            targets,
            confirmed,
        });
        preserved
    }
    async fn expire_room_pending(room: &mut Room, actor: &str, now: Instant) -> bool {
        let actual = room
            .recipients(actor, now)
            .into_iter()
            .filter_map(|peer| Some((peer.clone(), room.edges.get(&peer)?.target_binding()?)))
            .collect::<BTreeMap<_, _>>();
        let ids = room
            .pending
            .iter_mut()
            .filter_map(|(id, p)| {
                for target in &p.body.targets {
                    if actual.get(target) != p.bindings.get(target)
                        && !p.body.confirmed.contains(target)
                    {
                        p.terminal.insert(target.clone());
                    }
                }
                (now >= p.until
                    || p.body
                        .targets
                        .iter()
                        .all(|m| p.body.confirmed.contains(m) || p.terminal.contains(m)))
                .then(|| id.clone())
            })
            .collect::<Vec<_>>();
        let mut preserved = true;
        for id in ids {
            preserved &= Self::finish_pending(room, &id).await;
        }
        preserved
    }
    async fn expire_pending(&mut self) {
        for room in self.rooms.values_mut() {
            if !Self::expire_room_pending(room, &self.actor, Instant::now()).await {
                self.state.error = Some(HISTORY.into());
                self.state.issue = Some(Issue::History);
            }
        }
    }
    async fn send(&mut self, cid: ConversationId, text: String) -> Result<Response, String> {
        if !self.available() {
            return Err(UNAVAILABLE.into());
        }
        self.rooms
            .get_mut(&cid)
            .ok_or(UNAVAILABLE)?
            .send_text(&self.actor, text)
            .await
    }
    async fn confirm_join(
        &mut self,
        group: gc::Group,
        previous: String,
        invitation: Option<String>,
    ) -> Result<Response, String> {
        let key = group.id.clone();
        let (proof, deadline) = match self.join_flights.remove(&key) {
            Some((same, old, proof, deadline, expected))
                if same == group
                    && old == previous
                    && expected == invitation
                    && Instant::now() < deadline =>
            {
                (proof, deadline)
            }
            Some(flight) => {
                self.join_flights.insert(key, flight);
                return Err(UNAVAILABLE.into());
            }
            None => (
                gc::Proof::new().map_err(|_| UNAVAILABLE)?,
                Instant::now() + Duration::from_secs(59),
            ),
        };
        let result = if let Some(generation) = invitation.as_deref() {
            self.connection()?.join_v2(&group, &proof, generation).await
        } else {
            self.connection()?.join(&group, &proof, &previous).await
        };
        match result {
            Ok(v) => Ok(Response::Joined(
                self.record_grant(v, proof, deadline, false).await?,
            )),
            Err(e) => {
                if e == gc::Error::Uncertain
                    || (invitation.is_some() && matches!(e, gc::Error::Binding | gc::Error::Closed))
                {
                    self.join_flights
                        .insert(key, (group, previous, proof, deadline, invitation));
                }
                self.advise(e);
                self.next_sync = Instant::now();
                Err(UNAVAILABLE.into())
            }
        }
    }
    async fn submit_create(
        &mut self,
        mut flight: CreateFlight,
        recovery: bool,
    ) -> Result<Response, String> {
        flight.expire(Instant::now());
        let Some(proof) = flight.proof.as_ref() else {
            self.create_flight = Some(flight);
            return Err(UNAVAILABLE.into());
        };
        let outcome = match self.connection.as_mut() {
            Some(connection) => {
                connection
                    .create(&flight.name, &flight.members, &flight.nonce, proof)
                    .await
            }
            None => Err(gc::Error::Closed),
        };
        match outcome {
            Ok(view) => {
                let proof = flight.proof.take().ok_or(UNAVAILABLE)?;
                let cid = self
                    .record_grant(view, proof, flight.deadline, true)
                    .await?;
                if self.state.issue == Some(Issue::Uncertain) {
                    self.state.issue = None;
                    self.state.error = None;
                }
                Ok(Response::Joined(cid))
            }
            Err(error) => {
                self.advise(error);
                if recovery
                    || matches!(
                        error,
                        gc::Error::Uncertain | gc::Error::Binding | gc::Error::Closed
                    )
                {
                    if recovery && matches!(error, gc::Error::RoomUnavailable | gc::Error::Conflict)
                    {
                        flight.proof = None;
                    }
                    flight.expire(Instant::now());
                    if !flight.recoverable(Instant::now()) {
                        self.state.issue = Some(Issue::CreateUnrecoverable);
                        self.state.error =
                            Some("原创建无法恢复或席位已失效；请明确放弃后再新建。".into());
                    }
                    self.create_flight = Some(flight);
                }
                Err(UNAVAILABLE.into())
            }
        }
    }
    async fn command(&mut self, request: Request) -> Result<Response, String> {
        if !self.authority.load(Ordering::Acquire) {
            return Err(UNAVAILABLE.into());
        }
        match request {
            Request::RecoverLocal(id) => {
                if self.actor.is_empty()
                    || self.database.is_empty()
                    || self.session.ensure_current().is_err()
                {
                    return Err(UNAVAILABLE.into());
                }
                return Ok(Response::Joined(self.recover_local(&id).await?));
            }
            Request::AbandonLocal(id) => {
                // Explicit local abandonment only. Do not pretend a known
                // server invite or accepted seat was withdrawn. Its short
                // lease expires without renewal and no new group is created.
                self.local_grants.remove(&id).ok_or(UNAVAILABLE)?;
                if self.local_grants.is_empty() && self.state.issue.is_some_and(Issue::is_history) {
                    self.state.issue = None;
                    self.state.error = None;
                }
                return Ok(Response::Accepted);
            }
            Request::AbandonCreate => {
                // This does not delete an unknown room or withdraw real
                // invitations. A new creation requires another button click.
                self.create_flight = None;
                if matches!(
                    self.state.issue,
                    Some(Issue::Uncertain | Issue::CreateUnrecoverable)
                ) {
                    self.state.issue = None;
                    self.state.error = None;
                }
                return Ok(Response::Accepted);
            }
            Request::OpenHistory => {
                if self.actor.is_empty()
                    || self.database.is_empty()
                    || self.session.ensure_current().is_err()
                {
                    return Err(UNAVAILABLE.into());
                }
                self.history_failed = false;
                self.restore_history().await;
                if self.history_loaded {
                    return Ok(Response::Accepted);
                }
                return Err(HISTORY.into());
            }
            Request::Refresh => {
                let healthy = self
                    .connection
                    .as_ref()
                    .is_some_and(|c| c.ensure_current().is_ok());
                match refresh_action(self.state.availability, self.reinvite_capability, healthy) {
                    RefreshAction::Reconnect => {
                        self.clear_invitation_reads();
                        self.state.availability = Availability::Checking;
                        self.connection = None;
                    }
                    RefreshAction::ProbeReinvite => {
                        // A legacy or unknown extension does NOT invalidate
                        // a healthy original 127 connection or joined seats.
                        // This occurs only on one explicit refresh, on the
                        // same authenticated socket. No new background cycle.
                        self.clear_invitation_reads();
                        if let Some(c) = self.connection.as_mut() {
                            let probe = c.reinvite_capability().await;
                            let still_healthy = c.ensure_current().is_ok();
                            self.reinvite_capability = match probe {
                                Ok(gc::Capability::Supported) => ri::Capability::from_probe(
                                    ri::Probe::Value("group_control_reinvite_v1"),
                                ),
                                Ok(gc::Capability::Unsupported) => {
                                    ri::Capability::from_probe(ri::Probe::ConfirmedAbsent)
                                }
                                Err(error) => {
                                    if !still_healthy || error == gc::Error::ReadOnly {
                                        self.advise(error);
                                    }
                                    ri::Capability::from_probe(ri::Probe::Failed)
                                }
                            };
                        }
                    }
                    RefreshAction::Sync => {}
                }
                self.history_failed = false;
                self.next_connect = Instant::now();
                self.next_sync = Instant::now();
                return Ok(Response::Accepted);
            }
            Request::Page(page, tracked) => {
                if page >= self.page_count()
                    || tracked.len() > 7
                    || tracked.iter().any(|m| !self.directory.contains(m))
                {
                    return Err(UNAVAILABLE.into());
                }
                self.tracked = tracked;
                self.state.page = page;
                self.state.online.clear();
                self.next_sync = Instant::now();
                return Ok(Response::Accepted);
            }
            Request::Invitation(intent) => return self.invitation_action(intent).await,
            _ => {}
        }
        if !self.available() {
            return Err(UNAVAILABLE.into());
        }
        match request {
            Request::Create { name, members } => {
                if self.create_flight.is_some()
                    || self.local_grants.values().any(|grant| grant.created)
                {
                    return Err("请先恢复或明确放弃上次创建。".into());
                }
                let name = name.trim().to_owned();
                expire_presence(&mut self.state.online, self.online_deadline, Instant::now());
                let mut members = members;
                members.sort();
                if self.active_count() >= LIMIT
                    || !(2..=7).contains(&members.len())
                    || members.windows(2).any(|w| w[0] == w[1])
                    || members.iter().any(|m| {
                        m == &self.actor
                            || !self.directory.contains(m)
                            || self.state.online.get(m) != Some(&true)
                    })
                {
                    return Err("请选择2–7位近期在线的工作区成员。".into());
                }
                let flight = CreateFlight::new(name, members, Instant::now())?;
                self.submit_create(flight, false).await
            }
            Request::RecoverCreate => {
                let mut flight = self.create_flight.take().ok_or(UNAVAILABLE)?;
                flight.expire(Instant::now());
                if !flight.recoverable(Instant::now()) {
                    self.create_flight = Some(flight);
                    self.state.issue = Some(Issue::CreateUnrecoverable);
                    return Err("原创建无法恢复，请明确放弃后再新建。".into());
                }
                self.submit_create(flight, true).await
            }
            Request::Join(id) => {
                if self.reinvite_capability != ri::Capability::Legacy {
                    return Err(UNAVAILABLE.into());
                }
                if self.local_grants.contains_key(&id) {
                    return Err("已获服务器确认，请恢复原群的本机记录。".into());
                }
                if self.active_count() >= LIMIT && !self.join_flights.contains_key(&id) {
                    return Err("本机同时使用的群聊已达8个。".into());
                }
                let group = self
                    .state
                    .invites
                    .iter()
                    .find(|i| i.group.id == id)
                    .map(|i| i.group.clone())
                    .or_else(|| self.join_flights.get(&id).map(|f| f.0.clone()))
                    .ok_or("邀请已变化，请刷新。")?;
                if !self.join_flights.contains_key(&id)
                    && self
                        .invite_deadlines
                        .get(&id)
                        .is_none_or(|d| Instant::now() >= *d)
                {
                    return Err("邀请已超时，请对方重新邀请。".into());
                }
                let result = self.confirm_join(group, String::new(), None).await;
                if result.is_ok() {
                    self.state.invites.retain(|v| v.group.id != id);
                }
                result
            }
            Request::Reject(id) => {
                if self.reinvite_capability != ri::Capability::Legacy {
                    return Err(UNAVAILABLE.into());
                }
                if self.local_grants.contains_key(&id)
                    || !self.state.invites.iter().any(|v| v.group.id == id)
                {
                    return Err(UNAVAILABLE.into());
                }
                let proof = gc::Proof::new().map_err(|_| UNAVAILABLE)?;
                let result = self.connection()?.reject(&id, &proof).await;
                if let Err(e) = result {
                    self.advise(e);
                    return Err(UNAVAILABLE.into());
                }
                self.state.invites.retain(|v| v.group.id != id);
                self.next_sync = Instant::now();
                Ok(Response::Accepted)
            }
            Request::Rejoin(cid) => {
                let room = self
                    .rooms
                    .get(&cid)
                    .filter(|r| r.proof.is_none())
                    .ok_or(UNAVAILABLE)?;
                let group = room.meta.group.clone();
                let previous = room.meta.last_epoch.clone();
                if self.local_grants.contains_key(&group.id) {
                    return Err("已获服务器确认，请恢复原群的本机记录。".into());
                }
                if self.active_count() >= LIMIT && !self.join_flights.contains_key(&group.id) {
                    return Err(UNAVAILABLE.into());
                }
                self.confirm_join(group, previous, None).await
            }
            Request::Leave(cid) => {
                let room = self.rooms.get_mut(&cid).ok_or(UNAVAILABLE)?;
                room.locally_left = true;
                room.clock = None;
                room.view = None;
                room.disconnect().await;
                if let Some(proof) = room.proof.take() {
                    let id = room.meta.group.id.clone();
                    if let Err(e) = self.connection()?.leave(&id, &proof).await {
                        self.advise(e);
                        return Err("本机已退出；远端退出未确认，席位将按租约失效。".into());
                    }
                }
                self.next_sync = Instant::now();
                Ok(Response::Accepted)
            }
            Request::Revoke(cid, member) => {
                if self.reinvite_capability != ri::Capability::Legacy {
                    return Err(UNAVAILABLE.into());
                }
                let room = self.rooms.get(&cid).ok_or(UNAVAILABLE)?;
                if !room
                    .status(&self.actor, &member, &self.state.online, Instant::now())
                    .revoke
                {
                    return Err(UNAVAILABLE.into());
                }
                let proof = room.proof.as_ref().ok_or(UNAVAILABLE)?;
                match self
                    .connection
                    .as_mut()
                    .ok_or(UNAVAILABLE)?
                    .revoke(&room.meta.group.id, proof, &member)
                    .await
                {
                    Ok(v) if v.group == room.meta.group => {
                        // This response also lacks server_unix: apply negative
                        // membership/status changes only, then combined sync.
                        let room = self.rooms.get_mut(&cid).ok_or(UNAVAILABLE)?;
                        room.apply_poll_view(&self.actor, v).await;
                        self.next_sync = Instant::now();
                        Ok(Response::Accepted)
                    }
                    Ok(_) => Err(UNAVAILABLE.into()),
                    Err(e) => {
                        self.advise(e);
                        Err(UNAVAILABLE.into())
                    }
                }
            }
            Request::RetryLink(cid, member) => {
                self.rooms.get_mut(&cid).ok_or(UNAVAILABLE)?.retry_link(
                    &self.actor,
                    &member,
                    true,
                    Instant::now(),
                )?;
                Ok(Response::Accepted)
            }
            Request::WaitRetry(cid, member) => {
                self.rooms.get_mut(&cid).ok_or(UNAVAILABLE)?.retry_link(
                    &self.actor,
                    &member,
                    false,
                    Instant::now(),
                )?;
                Ok(Response::Accepted)
            }
            Request::Send(cid, text) => self.send(cid, text).await,
            Request::Change(cid, change) => {
                let room = self.rooms.get_mut(&cid).ok_or(UNAVAILABLE)?;
                room.change_activity(&self.actor, change).await?;
                Ok(Response::Accepted)
            }
            _ => Err(UNAVAILABLE.into()),
        }
    }
    // A v1 poll is intentionally insufficient to grant invitation authority.
    // Only sync_v2 supplied these generations and the server time anchor.
    fn invitation_view(&self, now: Instant) -> InvitationControls {
        let available = self.available();
        let access = if self.state.issue == Some(Issue::ReadOnly) {
            ri::Access::ReadOnly
        } else if available {
            ri::Access::Writable
        } else {
            ri::Access::Unknown
        };
        let mut incoming = BTreeMap::new();
        let mut outgoing = BTreeMap::new();
        if available
            && self.reinvite_capability == ri::Capability::Reinvite
            && let Some(clock) = self.reinvite_clock
        {
            incoming.extend(
                self.reinvite_incoming
                    .iter()
                    .filter(|(id, invite)| {
                        !self.local_grants.contains_key(*id)
                            && clock.deadline(invite.expires_unix).is_some_and(|d| now < d)
                    })
                    .map(|(id, invite)| (id.clone(), invite.clone())),
            );
            for (id, view) in &self.reinvite_outgoing {
                if self.rooms.values().any(|room| {
                    room.meta.group == view.group
                        && room.live(&self.actor, now)
                        && room.view.as_ref().is_some_and(|old| {
                            old.revision == view.revision
                                && old.seat(&self.actor).is_some_and(|p| {
                                    view.joined
                                        .iter()
                                        .find(|q| q.member == self.actor)
                                        .is_some_and(|q| p.epoch == q.epoch)
                                })
                        })
                }) {
                    let mut fresh = view.clone();
                    // Do not present an expired pending row as a current
                    // withdrawal or a freshly observed re-invite option.
                    if let Some(rows) = fresh.outgoing.as_mut() {
                        rows.retain(|row| {
                            row.state != gc::State::Pending
                                || row
                                    .invite_expires_unix
                                    .and_then(|u| clock.deadline(u))
                                    .is_some_and(|d| now < d)
                        });
                    }
                    outgoing.insert(id.clone(), fresh);
                }
            }
        }
        InvitationControls {
            capability: self.reinvite_capability,
            access,
            workspace: self.database.clone(),
            actor: self.actor.clone(),
            session: self.generation,
            read: self.reinvite_read,
            server_now: self.reinvite_server_unix,
            incoming,
            outgoing,
            uncertain: self.reinvite_flights.keys().cloned().collect(),
            joined: self
                .rooms
                .values()
                .filter(|r| available && r.live(&self.actor, now))
                .map(|r| r.meta.group.id.clone())
                .collect(),
        }
    }
    fn invitation_scope(&self, intent: &ri::Intent, group: &gc::Group) -> bool {
        let s = &intent.scope;
        s.workspace == self.database
            && s.actor == self.actor
            && s.session == self.generation
            && s.room == group.id
            && s.creator == group.creator
            && s.roster.len() == group.roster.len()
            && s.roster.iter().map(|(id, _)| id).collect::<BTreeSet<_>>()
                == group.roster.iter().collect::<BTreeSet<_>>()
            && group.roster.contains(&s.target)
            && s.target != group.creator
            && wire128::valid_generation(&intent.expected.0)
    }
    fn invitation_error(error: gc::Error) -> ri::ResultKind {
        match error {
            gc::Error::RateLimited => ri::ResultKind::RateLimited,
            gc::Error::RejectionAckRequired => ri::ResultKind::RejectionAckRequired,
            gc::Error::Conflict => ri::ResultKind::Conflict,
            gc::Error::RoomUnavailable => ri::ResultKind::Unavailable,
            gc::Error::Denied | gc::Error::ReadOnly => ri::ResultKind::Denied,
            _ => ri::ResultKind::Uncertain,
        }
    }
    async fn invitation_action(&mut self, intent: ri::Intent) -> Result<Response, String> {
        let (result, joined) = self.perform_invitation(&intent).await;
        Ok(Response::Invitation {
            intent,
            result,
            joined,
        })
    }
    async fn perform_invitation(
        &mut self,
        intent: &ri::Intent,
    ) -> (ri::ResultKind, Option<ConversationId>) {
        use ri::{Action as A, ResultKind as R};
        let now = Instant::now();
        let projection = self.invitation_view(now);
        if projection.capability != ri::Capability::Reinvite
            || projection.access != ri::Access::Writable
            || self.reinvite_clock.is_none()
        {
            return (R::Denied, None);
        }
        let room_id = &intent.scope.room;
        let member = &intent.scope.target;
        let generation = &intent.expected.0;
        if matches!(intent.action, A::Join | A::Decline) {
            let Some(invite) = projection.incoming.get(room_id) else {
                return (R::Conflict, None);
            };
            if !self.invitation_scope(intent, &invite.group)
                || member != &self.actor
                || invite.invite_generation != *generation
                || intent.acknowledge_rejection
            {
                return (R::Conflict, None);
            }
            if self.local_grants.contains_key(room_id) {
                return (R::Recorded, None);
            }
            if intent.action == A::Join {
                if self.active_count() >= LIMIT && !self.join_flights.contains_key(room_id) {
                    return (R::Unavailable, None);
                }
                let group = invite.group.clone();
                let result = self
                    .confirm_join(group, String::new(), Some(generation.clone()))
                    .await;
                return match result {
                    Ok(Response::Joined(id)) => {
                        self.state.invites.retain(|v| v.group.id != *room_id);
                        self.reinvite_incoming.remove(room_id);
                        (R::Recorded, Some(id))
                    }
                    _ if self.local_grants.contains_key(room_id) => (R::Recorded, None),
                    _ => {
                        let r = match self.state.issue {
                            Some(Issue::RateLimited) => R::RateLimited,
                            Some(Issue::Conflict) => R::Conflict,
                            Some(Issue::Denied | Issue::ReadOnly) => R::Denied,
                            Some(Issue::RoomUnavailable) => R::Unavailable,
                            _ => R::Uncertain,
                        };
                        (r, None)
                    }
                };
            }
            let Ok(proof) = gc::Proof::new() else {
                return (R::Unavailable, None);
            };
            let result = match self.connection.as_mut() {
                Some(c) => c.reject_v2(room_id, &proof, generation).await,
                _ => Err(gc::Error::Closed),
            };
            return match result {
                Ok(()) => {
                    self.state.invites.retain(|v| v.group.id != *room_id);
                    self.reinvite_incoming.remove(room_id);
                    self.next_sync = Instant::now();
                    (R::Recorded, None)
                }
                Err(e) => {
                    let kind = Self::invitation_error(e);
                    if matches!(
                        e,
                        gc::Error::ReadOnly
                            | gc::Error::Closed
                            | gc::Error::Uncertain
                            | gc::Error::Binding
                    ) {
                        self.advise(e);
                    }
                    (kind, None)
                }
            };
        }
        let Some(view) = projection.outgoing.get(room_id) else {
            return (R::Conflict, None);
        };
        let Some(row) = view.outgoing(member) else {
            return (R::Conflict, None);
        };
        if !self.invitation_scope(intent, &view.group)
            || view.group.creator != self.actor
            || row.invite_generation != *generation
        {
            return (R::Conflict, None);
        }
        let key = (room_id.clone(), member.clone());
        if self.reinvite_flights.contains_key(&key) {
            return (R::Uncertain, None);
        }
        let eligible = match intent.action {
            A::Invite => match row.state {
                gc::State::Expired | gc::State::Rejected | gc::State::Revoked => row
                    .invite_expires_unix
                    .is_some_and(|u| u <= projection.server_now),
                gc::State::Unavailable => true,
                _ => false,
            },
            A::Withdraw => row.state == gc::State::Pending && !intent.acknowledge_rejection,
            _ => false,
        };
        if !eligible {
            return (R::Conflict, None);
        }
        let prior = row.previously_rejected || row.state == gc::State::Rejected;
        if intent.action == A::Invite && intent.acknowledge_rejection != prior {
            return (
                if prior {
                    R::RejectionAckRequired
                } else {
                    R::Conflict
                },
                None,
            );
        }
        let Some((cid, room)) = self
            .rooms
            .iter()
            .find(|(_, r)| r.meta.group == view.group && r.live(&self.actor, Instant::now()))
        else {
            return (R::Denied, None);
        };
        let cid = cid.clone();
        let group = room.meta.group.clone();
        let Some(proof) = room.proof.as_ref() else {
            return (R::Denied, None);
        };
        let Some(connection) = self.connection.as_mut() else {
            return (R::Uncertain, None);
        };
        let outcome = if intent.action == A::Invite {
            if self.reinvite_flights.len() >= MAX_UNRESOLVED_INVITATIONS {
                return (R::Unavailable, None);
            }
            let Ok(nonce) = gc::random_id() else {
                return (R::Unavailable, None);
            };
            self.reinvite_flights.insert(
                key.clone(),
                InviteFlight {
                    expected: generation.clone(),
                    _nonce: nonce.clone(),
                },
            );
            connection
                .reinvite(
                    &group,
                    proof,
                    wire128::Reinvite {
                        member,
                        expected: generation,
                        nonce: &nonce,
                        acknowledge_rejection: intent.acknowledge_rejection,
                    },
                )
                .await
        } else {
            connection
                .revoke_v2(&group, proof, member, generation)
                .await
        };
        match outcome {
            Ok(v) => {
                self.reinvite_flights.remove(&key);
                self.reinvite_outgoing.remove(room_id);
                if let Some(room) = self.rooms.get_mut(&cid) {
                    room.apply_poll_view(&self.actor, v.legacy()).await;
                }
                self.next_sync = Instant::now();
                (R::Recorded, None)
            }
            Err(error) => {
                let result = Self::invitation_error(error);
                if result != R::Uncertain {
                    self.reinvite_flights.remove(&key);
                }
                if matches!(
                    error,
                    gc::Error::ReadOnly
                        | gc::Error::Closed
                        | gc::Error::Uncertain
                        | gc::Error::Binding
                ) {
                    self.advise(error);
                }
                if matches!(result, R::Conflict | R::RejectionAckRequired | R::Uncertain) {
                    self.reinvite_outgoing.remove(room_id);
                    self.next_sync = Instant::now();
                }
                (result, None)
            }
        }
    }
    fn snapshot(&mut self) -> Snapshot {
        let now = Instant::now();
        let available = self.available();
        self.state.page_count = self.page_count();
        self.state.pending_create = self.create_flight.as_ref().map(|f| f.projection(now));
        self.state.pending_local = self
            .local_grants
            .values_mut()
            .map(|grant| {
                grant.expire(now);
                grant.projection(now)
            })
            .collect();
        self.state.invites.retain(|i| {
            !self.local_grants.contains_key(&i.group.id)
                && self
                    .invite_deadlines
                    .get(&i.group.id)
                    .is_some_and(|d| now < *d)
        });
        expire_presence(&mut self.state.online, self.online_deadline, now);
        self.state.rooms = self
            .rooms
            .iter()
            .map(|(cid, room)| {
                let joined = available && room.live(&self.actor, now);
                (
                    cid.clone(),
                    RoomView {
                        meta: room.meta.group.clone(),
                        members: room
                            .meta
                            .group
                            .roster
                            .iter()
                            .map(|id| {
                                if !available {
                                    MemberStatusView {
                                        member: id.clone(),
                                        status: MemberStatus::Unknown,
                                        revoke: false,
                                        retry: false,
                                        wait_retry: false,
                                    }
                                } else {
                                    room.status(&self.actor, id, &self.state.online, now)
                                }
                            })
                            .collect(),
                        messages: room.messages.clone(),
                        activity: room.activity.clone(),
                        ready: joined
                            && room.pending.len() < MAX_PENDING_PER_ROOM
                            && !room.recipients(&self.actor, now).is_empty(),
                        pending_count: room.pending.len(),
                        joined,
                        waiting_authority: available
                            && room.proof.is_some()
                            && room.clock.is_none(),
                        rejoin: available
                            && room.proof.is_none()
                            && !self.local_grants.contains_key(&room.meta.group.id),
                    },
                )
            })
            .collect();
        self.state.invitation_controls = Some(self.invitation_view(now));
        self.state.clone()
    }
}
pub(crate) fn start(
    session: Arc<Session>,
    slug: String,
    members: Vec<MemberChoice>,
    generation: u64,
) -> Handle {
    let (calls, rx) = async_channel::bounded::<Call>(32);
    let (send, updates) = watch::channel(Snapshot::default());
    let (stop, mut stopped) = oneshot::channel();
    let authority = Arc::new(AtomicBool::new(true));
    let actor_authority = authority.clone();
    let task = tokio::spawn(async move {
        let mut hub = Hub::new(session, slug, members, actor_authority.clone(), generation);
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            if hub.session.ensure_current().is_err() {
                break;
            }
            tokio::select! {
                biased;
                _=&mut stopped=>break,
                call=rx.recv()=>{let Ok((r,reply))=call else{break;};let _=reply.send(hub.command(r).await);}
                Some(result)=hub.tasks.join_next(),if !hub.tasks.is_empty()=>{if let Ok(f)=result{hub.complete(f).await;}}
                _=tick.tick()=>{
                    hub.expire_edges().await;hub.expire_pending().await;
                    if !actor_authority.load(Ordering::Acquire) { break; }
                    hub.connect().await;
                    if !actor_authority.load(Ordering::Acquire) { break; }
                    hub.sync().await;
                    if !actor_authority.load(Ordering::Acquire) { break; }
                    hub.receive_events().await;
                    hub.start_offer().await;hub.post_one().await;hub.poll_one().await;
                }
            }
            let next = hub.snapshot();
            if send.receiver_count() == 0 {
                break;
            }
            // A workspace-wide passive coordinator must not cause a UI refresh
            // twice a second when all authoritative state is unchanged.
            let changed = { *send.borrow() != next };
            if changed && send.send(next).is_err() {
                break;
            }
        }
        actor_authority.store(false, Ordering::Release);
        send.send_replace(Snapshot::default());
        let mut local_closed = true;
        for room in hub.rooms.values_mut() {
            local_closed &= room.disconnect().await;
            // No automatic resend or join at shutdown; finish only actual ACKs.
            let ids = room.pending.keys().cloned().collect::<Vec<_>>();
            for id in ids {
                Hub::finish_pending(room, &id).await;
            }
        }
        // Drain completed gathering sockets with bounded lifetime; no detached
        // task owns account proof or can publish after the actor stops.
        while !hub.tasks.is_empty() {
            match tokio::time::timeout(Duration::from_secs(17), hub.tasks.join_next()).await {
                Ok(Some(Ok(Finished { result: Ok(p), .. }))) => {
                    local_closed &= tokio::time::timeout(Duration::from_secs(2), p.chat.close())
                        .await
                        .is_ok_and(|r| r.is_ok());
                }
                Ok(Some(Ok(Finished { result: Err(_), .. }))) => {}
                Ok(None) => break,
                _ => {
                    local_closed = false;
                    break;
                }
            }
        }
        hub.tasks.abort_all();
        if local_closed {
            Ok(())
        } else {
            Err("群聊本机关闭未完全确认，请退出应用确认断开。".into())
        }
    });
    Handle {
        calls,
        updates,
        stop: Some(stop),
        authority,
        task,
        stop_result: None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refresh_existing_healthy_127_does_not_reconnect_or_withdraw_joined_authority() {
        for extension in [ri::Capability::Legacy, ri::Capability::Unknown] {
            assert_eq!(
                refresh_action(Availability::Supported, extension, true),
                RefreshAction::ProbeReinvite
            );
            assert!(control_available(Availability::Supported, true, true));
        }
        assert_eq!(
            refresh_action(Availability::Supported, ri::Capability::Reinvite, true),
            RefreshAction::Sync
        );
        assert_eq!(
            refresh_action(Availability::Unsupported, ri::Capability::Legacy, false),
            RefreshAction::Reconnect
        );
        for extension in [
            ri::Capability::Legacy,
            ri::Capability::Unknown,
            ri::Capability::Reinvite,
        ] {
            assert_eq!(
                refresh_action(Availability::Supported, extension, false),
                RefreshAction::Reconnect
            );
            assert!(!control_available(Availability::Supported, true, false));
        }
    }
    #[test]
    fn lost_reinvite_reply_remains_bound_until_actual_generation_or_acceptance() {
        let flight = InviteFlight {
            expected: "3".repeat(64),
            _nonce: "4".repeat(64),
        };
        let mut row = wire128::OutgoingV2 {
            member: "c".into(),
            state: gc::State::Rejected,
            invite_generation: flight.expected.clone(),
            invite_expires_unix: Some(100),
            previously_rejected: true,
        };
        assert!(flight.unresolved(None));
        assert!(flight.unresolved(Some(&row)));
        row.state = gc::State::Expired;
        assert!(flight.unresolved(Some(&row)));
        row.invite_generation = "5".repeat(64);
        assert!(!flight.unresolved(Some(&row)));
        row.invite_generation = flight.expected.clone();
        row.state = gc::State::Accepted;
        assert!(!flight.unresolved(Some(&row)));
        assert_eq!(flight._nonce, "4".repeat(64));
        assert_eq!(MAX_UNRESOLVED_INVITATIONS, 56);
    }
    #[tokio::test]
    async fn stop_revokes_immediately_and_never_confirms_pending_local_write() {
        let (calls, _rx) = async_channel::bounded(1);
        let (_snap, updates) = watch::channel(Snapshot::default());
        let (stop, stopped) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let authority = Arc::new(AtomicBool::new(true));
        let local_finished = Arc::new(AtomicBool::new(false));
        let witness = local_finished.clone();
        let task = tokio::spawn(async move {
            stopped.await.unwrap();
            finished.await.unwrap(); // actual outstanding async local-work boundary
            witness.store(true, Ordering::Release);
            Ok(())
        });
        let mut handle = Handle {
            calls,
            updates,
            stop: Some(stop),
            authority: authority.clone(),
            task,
            stop_result: None,
        };
        assert!(
            handle
                .stop_with_timeout(Duration::from_millis(20))
                .await
                .is_err()
        );
        assert!(!authority.load(Ordering::Acquire));
        assert!(!local_finished.load(Ordering::Acquire));
        assert!(handle.enqueue(Request::Refresh).is_err());
        assert!(!handle.task.is_finished());
        // Stop timeout cannot discard the still-owned actor. Clearing or
        // switching must await actual completion, then only a fresh actor.
        done.send(()).unwrap();
        assert!(
            handle
                .stop_with_timeout(Duration::from_secs(1))
                .await
                .is_ok()
        );
        assert!(local_finished.load(Ordering::Acquire));
        assert!(handle.stop().await.is_ok());
    }
    #[test]
    fn uncertain_create_uses_exact_original_inputs_and_never_extends_initial_seat() {
        let start = Instant::now();
        let mut flight =
            CreateFlight::new("Original group".into(), vec!["b".into(), "c".into()], start)
                .unwrap();
        let original_nonce = flight.nonce.clone();
        assert!(flight.recoverable(start + Duration::from_secs(58)));
        assert_eq!(flight.projection(start).name, "Original group");
        assert_eq!(flight.members, vec!["b".to_owned(), "c".to_owned()]);
        flight.expire(start + Duration::from_secs(59));
        assert!(flight.proof.is_none());
        assert!(!flight.recoverable(start + Duration::from_secs(60)));
        assert!(
            !flight
                .projection(start + Duration::from_secs(300))
                .recoverable
        );
        assert_eq!(flight.nonce, original_nonce);
    }
    #[tokio::test]
    async fn confirmed_create_and_join_recover_only_the_local_archive() {
        let root = tempfile::tempdir().unwrap();
        let group: gc::Group = serde_json::from_value(serde_json::json!({
            "id":"f".repeat(64),"name":"Confirmed group","creator":"a","roster":["a","b","c"]
        }))
        .unwrap();
        // These are the already-confirmed synthetic responses to one create
        // and one join, not responses claimed from a production server.
        for (actor, created) in [("a", true), ("b", false)] {
            let scope = root.path().join(actor);
            std::fs::write(&scope, b"blocking the local directory").unwrap();
            let view = synthetic_view(&group, actor, &["a", "b"]);
            let deadline = Instant::now() + Duration::from_secs(59);
            let mut grant =
                LocalGrant::new(view.clone(), gc::Proof::new().unwrap(), deadline, created);
            let direct = Direct::group_v2("ws_test", &format!("user:{actor}"), &group.id).unwrap();
            // Real encrypted archive initialization/read fails on an actual
            // local filesystem problem. No mocked success or group RPC exists
            // in the materialization path.
            let blocked =
                Archive::isolated_ui_test_archive(&scope, "synthetic-owner", direct.clone());
            assert!(grant.materialize("ws_test", actor, blocked).await.is_err());
            assert!(grant.proof.is_some());
            assert!(grant.view == view);
            assert_eq!(grant.deadline, deadline);
            let pending = grant.projection(Instant::now());
            assert!(pending.group == group && pending.created == created && pending.recoverable);
            assert!(scope.is_file());
            std::fs::remove_file(&scope).unwrap();
            std::fs::create_dir(&scope).unwrap();
            let reopened =
                Archive::isolated_ui_test_archive(&scope, "synthetic-owner", direct.clone());
            let room = grant.materialize("ws_test", actor, reopened).await.unwrap();
            assert_eq!(room.store.direct.conversation, direct.conversation);
            assert!(room.meta.group == group);
            assert!(room.view.as_ref() == Some(&view));
            assert_eq!(room.initial_deadline, Some(deadline));
            assert!(room.proof.is_some() && grant.proof.is_none());
            assert!(room.clock.is_none() && room.edges.is_empty());
            assert!(room.recipients(actor, Instant::now()).is_empty());
            assert!(
                room.store
                    .group_restore(&room.meta)
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert!(
                grant
                    .materialize("ws_test", actor, room.store.clone())
                    .await
                    .is_err()
            );
        }
        let mut expired = LocalGrant::new(
            synthetic_view(&group, "a", &["a", "b"]),
            gc::Proof::new().unwrap(),
            Instant::now(),
            true,
        );
        let direct = Direct::group_v2("ws_test", "user:a", &group.id).unwrap();
        let never_opened = root.path().join("expired");
        let store = Archive::isolated_ui_test_archive(&never_opened, "synthetic-owner", direct);
        assert!(expired.materialize("ws_test", "a", store).await.is_err());
        assert!(expired.proof.is_none() && !expired.projection(Instant::now()).recoverable);
        assert!(!never_opened.exists());
    }
    #[test]
    fn group_history_keychain_diagnosis_is_typed_and_bilingual() {
        use crate::collaboration::history::KeychainFailure;
        use std::io;
        for (reason, zh, en) in [
            (KeychainFailure::Authorization, "授权", "denied"),
            (KeychainFailure::Missing, "未找到", "missing"),
            (KeychainFailure::Timeout, "超时", "timed out"),
            (KeychainFailure::Unavailable, "无法访问", "unavailable"),
        ] {
            let issue = Issue::history(io::Error::new(io::ErrorKind::PermissionDenied, reason));
            assert_eq!(issue, Issue::Keychain(reason));
            assert!(issue.is_history());
            let zh_text = issue.keychain_label(false).unwrap();
            let en_text = issue.keychain_label(true).unwrap();
            assert!(zh_text.contains(zh) && zh_text.contains("原记录已保留"));
            assert!(en_text.contains(en) && en_text.contains("Your history is intact"));
        }
        let ordinary = Issue::history(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Keychain access was denied",
        ));
        assert_eq!(ordinary, Issue::History);
        assert!(
            ordinary.keychain_label(false).is_none() && ordinary.keychain_label(true).is_none()
        );
    }
    #[test]
    fn lost_connection_never_keeps_supported_authority_and_presence_expires() {
        assert!(!control_available(Availability::Supported, true, false));
        assert!(!control_available(Availability::Failed, true, true));
        assert!(!control_available(Availability::Checking, true, true));
        assert!(!control_available(Availability::Unsupported, true, true));
        assert!(!control_available(Availability::Supported, false, true));
        assert!(control_available(Availability::Supported, true, true));
        let now = Instant::now();
        let mut online = BTreeMap::from([("b".into(), true)]);
        expire_presence(&mut online, Some(now + Duration::from_secs(1)), now);
        assert_eq!(online.get("b"), Some(&true));
        expire_presence(&mut online, Some(now), now);
        assert!(!online.contains_key("b"));
    }
    #[tokio::test]
    async fn deterministic_retry_rights_and_real_seat_deadline() {
        let root = tempfile::tempdir().unwrap();
        let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Retry fixture","creator":"a","roster":["a","b","c"]})).unwrap();
        let now = Instant::now();
        let mut a = synthetic_room(root.path(), &group, "a", &["a", "b"]).await;
        let mut b = synthetic_room(root.path(), &group, "b", &["a", "b"]).await;
        let mut ab = Edge::waiting("b".repeat(64), now);
        ab.phase = Phase::Failed;
        a.edges.insert("b".into(), ab);
        let mut ba = Edge::waiting("a".repeat(64), now);
        ba.phase = Phase::Failed;
        b.edges.insert("a".into(), ba);
        assert!(a.retry_link("a", "b", false, now).is_err());
        assert!(b.retry_link("b", "a", true, now).is_err());
        assert!(a.retry_link("a", "b", true, now).is_ok());
        assert!(b.retry_link("b", "a", false, now).is_ok());
        a.edges.get_mut("b").unwrap().phase = Phase::Failed;
        a.view
            .as_mut()
            .unwrap()
            .joined
            .iter_mut()
            .find(|s| s.member == "b")
            .unwrap()
            .lease_expires_unix = 101;
        assert!(a.retry_link("a", "b", true, Instant::now()).is_err());
    }
    #[tokio::test]
    async fn expired_remote_seat_is_not_connecting() {
        let root = tempfile::tempdir().unwrap();
        let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Seat fixture","creator":"a","roster":["a","b","c"]})).unwrap();
        let mut room = synthetic_room(root.path(), &group, "a", &["a", "b"]).await;
        room.view
            .as_mut()
            .unwrap()
            .joined
            .iter_mut()
            .find(|s| s.member == "b")
            .unwrap()
            .lease_expires_unix = 101;
        assert!(room.live("a", Instant::now()));
        assert!(
            room.status("a", "b", &BTreeMap::new(), Instant::now())
                .status
                == MemberStatus::Offline
        );
    }
    #[test]
    fn seven_pairs_two_rounds_share_one_budget_without_exceeding_limit() {
        let mut budget = Budget::default();
        let base = Instant::now();
        let mut permitted = Vec::new();
        for i in 0..40 {
            let now = base + Duration::from_millis(i * 500);
            if budget.take(now, 12, Duration::from_secs(10), Duration::from_millis(950)) {
                permitted.push(now);
            }
        }
        assert!(permitted.len() >= 14);
        for now in &permitted {
            assert!(
                permitted
                    .iter()
                    .filter(|p| **p <= *now && now.duration_since(**p) < Duration::from_secs(10))
                    .count()
                    <= 12
            );
        }
    }

    fn synthetic_view(group: &gc::Group, actor: &str, joined: &[&str]) -> gc::View {
        let seats = joined
            .iter()
            .map(|m| serde_json::json!({"member":m,"epoch":m.repeat(64),"lease_expires_unix":160}))
            .collect::<Vec<_>>();
        let outgoing = if actor == "a" {
            Some(["b","c"].iter().map(|m|serde_json::json!({"member":m,"state":if joined.contains(m){"accepted"}else{"pending"}})).collect::<Vec<_>>())
        } else {
            None
        };
        serde_json::from_value(serde_json::json!({"group":group,"revision":1,"joined":seats,"own_state":"accepted","outgoing":outgoing})).unwrap()
    }
    async fn synthetic_room(
        root: &std::path::Path,
        group: &gc::Group,
        actor: &str,
        joined: &[&str],
    ) -> Room {
        synthetic_room_with_seed(root, group, actor, joined, None).await
    }
    async fn synthetic_room_with_seed(
        root: &std::path::Path,
        group: &gc::Group,
        actor: &str,
        joined: &[&str],
        seed: Option<[u8; 32]>,
    ) -> Room {
        let direct = Direct::group_v2("ws_test", &format!("user:{actor}"), &group.id).unwrap();
        let store = match seed {
            Some(seed) => Archive::group_test_with_key(root, "synthetic-owner", direct, seed),
            None => Archive::isolated_ui_test_archive(root, "synthetic-owner", direct),
        };
        let meta = Meta {
            database: "ws_test".into(),
            group: group.clone(),
            last_epoch: actor.repeat(64),
            recorded_at: SystemTime::now(),
        };
        store.restore().await.unwrap();
        store.group_meta(meta.clone()).await.unwrap();
        let sync:gc::Sync=serde_json::from_value(serde_json::json!({"workspace":"ws_test","presence":[],"invites":[],"groups":[],"server_unix":100})).unwrap();
        Room {
            meta,
            store,
            proof: Some(gc::Proof::new().unwrap()),
            view: Some(synthetic_view(group, actor, joined)),
            clock: Some(gc::Clock::from_sync(Instant::now(), &sync)),
            initial_deadline: None,
            edges: BTreeMap::new(),
            activity: Some(Activity::default()),
            messages: Vec::new(),
            pending: BTreeMap::new(),
            locally_left: false,
        }
    }
    async fn next_text(edge: &mut Edge) -> String {
        use surreal_ck_peer_transport::chat::Event;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(Event::Text(text)) = edge.events.as_mut().unwrap().recv().await {
                    return text;
                }
            }
        })
        .await
        .unwrap()
    }
    async fn vnet_pair(
        left: &str,
        right: &str,
        network: u8,
    ) -> (
        Edge,
        Edge,
        Arc<tokio::sync::Mutex<surreal_ck_peer_transport::webrtc::util::vnet::router::Router>>,
    ) {
        use surreal_ck_peer_transport::{
            Peer,
            webrtc::{
                api::setting_engine::SettingEngine,
                util::vnet::{
                    net::{Net, NetConfig},
                    router::{Router, RouterConfig},
                },
            },
        };
        let router = Arc::new(tokio::sync::Mutex::new(
            Router::new(RouterConfig {
                cidr: format!("10.{network}.0.0/24"),
                ..Default::default()
            })
            .unwrap(),
        ));
        let mut peers = Vec::new();
        for i in [1, 2] {
            let net = Arc::new(Net::new(Some(NetConfig {
                static_ips: vec![format!("10.{network}.0.{i}")],
                ..Default::default()
            })));
            let nic = net.get_nic().unwrap();
            router.lock().await.add_net(nic.clone()).await.unwrap();
            nic.lock().await.set_router(router.clone()).await.unwrap();
            let mut settings = SettingEngine::default();
            settings.set_vnet(Some(net));
            peers.push(
                Peer::new_with_settings(TransportRoute::Direct, vec![], settings)
                    .await
                    .unwrap(),
            );
        }
        router.lock().await.start().await.unwrap();
        let (a, mut ae) = Chat::from_peer(peers.remove(0), true).await.unwrap();
        let (b, mut be) = Chat::from_peer(peers.remove(0), false).await.unwrap();
        let offer = a.offer_json().await.unwrap();
        assert!(gc::data_sdp_hash(&offer, "offer").is_ok());
        let answer = b.answer_json(&offer).await.unwrap();
        assert!(gc::data_sdp_hash(&answer, "answer").is_ok());
        a.accept_answer_json(&answer).await.unwrap();
        while !matches!(
            ae.recv().await,
            Some(surreal_ck_peer_transport::chat::Event::Open)
        ) {}
        while !matches!(
            be.recv().await,
            Some(surreal_ck_peer_transport::chat::Event::Open)
        ) {}
        let now = Instant::now();
        let mk = |chat, events, peer: &str| Edge {
            peer_epoch: peer.repeat(64),
            attempt: 1,
            nonce: "1".repeat(64),
            route: gc::Route::Direct,
            phase: Phase::Connected,
            until: now + Duration::from_secs(45),
            posted: true,
            chat: Some(Arc::new(chat)),
            events: Some(events),
            raw: None,
            offer_hash: None,
        };
        (mk(a, ae, right), mk(b, be, left), router)
    }
    async fn route_message(
        sender: &mut Room,
        sender_key: &str,
        receiver: &mut Room,
        receiver_key: &str,
    ) {
        let text = next_text(receiver.edges.get_mut(sender_key).unwrap()).await;
        let received = receiver.edges[sender_key].target_binding().unwrap();
        receiver
            .handle_frame(receiver_key, sender_key, &received, &text)
            .await
            .unwrap();
        let ack = next_text(sender.edges.get_mut(receiver_key).unwrap()).await;
        let receipt = sender.edges[receiver_key].target_binding().unwrap();
        sender
            .handle_frame(sender_key, receiver_key, &receipt, &ack)
            .await
            .unwrap();
    }
    #[tokio::test]
    async fn group_v2_preferences_persist_on_exact_joined_conversation_only() {
        let root = tempfile::tempdir().unwrap();
        let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"a".repeat(64),"name":"Same local name","creator":"a","roster":["a","b","c"]})).unwrap();
        let mut other = group.clone();
        other.id = "b".repeat(64);
        use ring::rand::{SecureRandom, SystemRandom};
        let mut seed = [0u8; 32];
        SystemRandom::new().fill(&mut seed).unwrap();
        let mut a =
            synthetic_room_with_seed(root.path(), &group, "a", &["a", "b"], Some(seed)).await;
        let b = synthetic_room_with_seed(root.path(), &other, "a", &["a", "b"], Some(seed)).await;
        async fn reopened_activity(room: &Room) -> Activity {
            // A fresh archive must first bind the actual encrypted generation,
            // exactly like the production group history restore path.
            let store = room.store.group_test_reopen();
            store.group_restore(&room.meta).await.unwrap();
            store.activity().await.unwrap()
        }
        assert_ne!(a.store.direct.conversation, b.store.direct.conversation);
        let nonce = "c".repeat(64);
        let incoming = a.store.direct.group_message("user:b", &nonce);
        let row = Message {
            id: incoming.clone(),
            mine: false,
            text: "one actual archived incoming row".into(),
            delivery: Delivery::Sent,
            at: SystemTime::now(),
        };
        let body = Body {
            sender: "b".into(),
            nonce,
            text: row.text.clone(),
            targets: BTreeSet::from(["a".into()]),
            confirmed: BTreeSet::new(),
        };
        a.store.group_record(&a.meta, row, body).await.unwrap();
        let original = a.store.activity().await.unwrap();
        assert_eq!(original.unread, 1);
        assert_eq!(original.latest.as_ref(), Some(&incoming));
        a.change_activity("a", Change::Pin(true)).await.unwrap();
        a.change_activity("a", Change::Mute(true)).await.unwrap();
        let loaded = reopened_activity(&a).await;
        assert!(loaded.pinned && loaded.muted);
        assert_eq!(loaded.unread, original.unread);
        assert_eq!(loaded.latest, original.latest);
        let separate = reopened_activity(&b).await;
        assert!(!separate.pinned && !separate.muted);
        a.change_activity("a", Change::Pin(false)).await.unwrap();
        a.change_activity("a", Change::Mute(false)).await.unwrap();
        let loaded = reopened_activity(&a).await;
        assert!(!loaded.pinned && !loaded.muted);
        assert_eq!(loaded.unread, original.unread);
        assert_eq!(loaded.latest, original.latest);
        a.proof = None;
        assert!(a.change_activity("a", Change::Pin(true)).await.is_err());
        assert!(a.change_activity("a", Change::Mute(true)).await.is_err());
        assert!(
            a.change_activity("a", Change::ReadThrough(incoming.clone()))
                .await
                .is_err()
        );
        assert!(!reopened_activity(&a).await.pinned);
        assert!(!reopened_activity(&a).await.muted);
        let after = reopened_activity(&a).await;
        assert_eq!(after.unread, 1);
        assert_eq!(after.latest, Some(incoming));
    }
    #[tokio::test]
    async fn healthy_group_member_can_receive_while_another_ack_is_pending_bounded() {
        tokio::time::timeout(Duration::from_secs(25),async{
            let root=tempfile::tempdir().unwrap();
            let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Independent ACK fixture","creator":"a","roster":["a","b","c"]})).unwrap();
            let(mut a,mut b,mut c)=(synthetic_room(root.path(),&group,"a",&["a","b","c"]).await,
                synthetic_room(root.path(),&group,"b",&["a","b","c"]).await,
                synthetic_room(root.path(),&group,"c",&["a","b","c"]).await);
            let(ab,ba,r1)=vnet_pair("a","b",28).await;let(ac,ca,r2)=vnet_pair("a","c",29).await;
            a.edges.insert("b".into(),ab);b.edges.insert("a".into(),ba);
            a.edges.insert("c".into(),ac);c.edges.insert("a".into(),ca);
            for i in 0..MAX_PENDING_PER_ROOM {
                // C's actual data channel remains open, but only B consumes
                // and acknowledges. Earlier C receipts cannot block B.
                assert!(matches!(a.send_text("a",format!("message-{i}")).await.unwrap(),Response::Queued));
                route_message(&mut a,"a",&mut b,"b").await;
                assert_eq!(a.pending.len(),i+1);
                assert_eq!(b.messages.len(),i+1);
                assert_eq!(a.messages[i].confirmed,BTreeSet::from(["b".into()]));
                assert_eq!(a.messages[i].targets,BTreeSet::from(["b".into(),"c".into()]));
            }
            assert!(a.send_text("a","must respect pending bound".into()).await.is_err());
            assert_eq!(a.pending.len(),MAX_PENDING_PER_ROOM);
            assert_eq!(b.messages.len(),MAX_PENDING_PER_ROOM);
            assert!(c.messages.is_empty());
            let restored=a.store.group_restore(&a.meta).await.unwrap();
            assert_eq!(restored.len(),MAX_PENDING_PER_ROOM);
            assert!(restored.iter().all(|(_,body)|body.confirmed==BTreeSet::from(["b".into()])&&body.targets==BTreeSet::from(["b".into(),"c".into()])));
            // Exercise the exact production expiration path at the original
            // per-message 30-second deadlines, without a wall-clock sleep.
            // Both actual channels are still open; no membership shortcut.
            assert_eq!(SEND_TIMEOUT,Duration::from_secs(30));
            let first_deadline=a.pending.values().map(|p|p.until).min().unwrap();
            let last_deadline=a.pending.values().map(|p|p.until).max().unwrap();
            let just_before=first_deadline.checked_sub(Duration::from_nanos(1)).unwrap();
            assert_eq!(a.recipients("a",just_before),BTreeSet::from(["b".into(),"c".into()]));
            assert!(Hub::expire_room_pending(&mut a,"a",just_before).await);
            assert_eq!(a.pending.len(),MAX_PENDING_PER_ROOM);
            assert!(Hub::expire_room_pending(&mut a,"a",last_deadline).await);
            assert!(a.pending.is_empty());
            let after_timeout=a.store.group_restore(&a.meta).await.unwrap();
            assert_eq!(after_timeout.len(),MAX_PENDING_PER_ROOM);
            assert!(after_timeout.iter().all(|(_,body)|body.confirmed==BTreeSet::from(["b".into()])&&body.targets==BTreeSet::from(["b".into(),"c".into()])));
            // C really consumes one original queued data-channel frame and
            // emits its own late ACK; it was never resent. Once A's original
            // pending entry is gone, a delayed actual ACK cannot rewrite it.
            route_message(&mut a,"a",&mut c,"c").await;
            assert_eq!(c.messages.len(),1);
            assert_eq!(c.messages[0].row.text,"message-0");
            assert!(a.pending.is_empty());
            let after_late=a.store.group_restore(&a.meta).await.unwrap();
            assert_eq!(after_late.len(),MAX_PENDING_PER_ROOM);
            assert!(after_late.iter().all(|(_,body)|body.confirmed==BTreeSet::from(["b".into()])));
            // Ninth submission was rejected by the unchanged bound. B now
            // genuinely receives and acknowledges the tenth submission.
            assert!(matches!(a.send_text("a","tenth after expiry".into()).await.unwrap(),Response::Queued));
            route_message(&mut a,"a",&mut b,"b").await;
            assert_eq!(b.messages.len(),MAX_PENDING_PER_ROOM+1);
            assert_eq!(b.messages.last().unwrap().row.text,"tenth after expiry");
            assert_eq!(a.messages.last().unwrap().confirmed,BTreeSet::from(["b".into()]));
            assert_eq!(a.messages.last().unwrap().targets,BTreeSet::from(["b".into(),"c".into()]));
            assert_eq!(a.pending.len(),1);
            assert!(!a.apply_poll_view("a",synthetic_view(&group,"a",&["a","b"])).await);
            assert!(Hub::expire_room_pending(&mut a,"a",Instant::now()).await);
            assert!(a.pending.is_empty());
            // A confirmed negative membership update drops only C. Sending
            // again targets B alone, and B's real ACK releases it immediately.
            assert!(matches!(a.send_text("a","after C leaves".into()).await.unwrap(),Response::Queued));
            route_message(&mut a,"a",&mut b,"b").await;
            assert_eq!(b.messages.last().unwrap().row.text,"after C leaves");
            assert_eq!(a.messages.last().unwrap().confirmed,BTreeSet::from(["b".into()]));
            assert_eq!(a.messages.last().unwrap().targets,BTreeSet::from(["b".into()]));
            assert!(a.pending.is_empty());
            assert_eq!(a.recipients("a",Instant::now()),BTreeSet::from(["b".into()]));
            assert!(!a.edges.contains_key("c"));
            for room in [&mut a,&mut b,&mut c]{room.disconnect().await;}
            for r in [r1,r2]{r.lock().await.stop().await.unwrap();}
        }).await.expect("bounded independent group receipt test timed out");
    }
    #[tokio::test]
    async fn actual_virtual_data_channels_partial_membership_and_restart() {
        tokio::time::timeout(Duration::from_secs(30),async{
            let root=tempfile::tempdir().unwrap();
            let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Local group","creator":"a","roster":["a","b","c"]})).unwrap();
            let(mut a,mut b)=(synthetic_room(root.path(),&group,"a",&["a","b"]).await,
                synthetic_room(root.path(),&group,"b",&["a","b"]).await);
            let(ab,ba,r1)=vnet_pair("a","b",21).await;a.edges.insert("b".into(),ab);b.edges.insert("a".into(),ba);
            assert_eq!(a.recipients("a",Instant::now()),BTreeSet::from(["b".into()]));
            assert!(matches!(a.send_text("a","before C joins".into()).await.unwrap(),Response::Queued));
            route_message(&mut a,"a",&mut b,"b").await;
            assert_eq!(a.messages[0].confirmed,BTreeSet::from(["b".into()]));
            assert_eq!(a.messages[0].targets,BTreeSet::from(["b".into()]));
            let mut c=synthetic_room(root.path(),&group,"c",&["a","b","c"]).await;
            assert!(c.messages.is_empty());
            let(ac,ca,r2)=vnet_pair("a","c",22).await;a.edges.insert("c".into(),ac);c.edges.insert("a".into(),ca);
            let(bc,cb,r3)=vnet_pair("b","c",23).await;b.edges.insert("c".into(),bc);c.edges.insert("b".into(),cb);
            a.view=Some(synthetic_view(&group,"a",&["a","b","c"]));b.view=Some(synthetic_view(&group,"b",&["a","b","c"]));
            // C did not receive the prior text automatically when it joined.
            assert!(c.store.group_restore(&c.meta).await.unwrap().is_empty());
            for (actor,text) in [("a","A once"),("b","B once"),("c","C once")]{
                match actor {
                    "a"=>{a.send_text("a",text.into()).await.unwrap();route_message(&mut a,"a",&mut b,"b").await;route_message(&mut a,"a",&mut c,"c").await;}
                    "b"=>{b.send_text("b",text.into()).await.unwrap();route_message(&mut b,"b",&mut a,"a").await;route_message(&mut b,"b",&mut c,"c").await;}
                    _=>{c.send_text("c",text.into()).await.unwrap();route_message(&mut c,"c",&mut a,"a").await;route_message(&mut c,"c",&mut b,"b").await;}
                }
            }
            for (actor,room) in [("a",&a),("b",&b),("c",&c)]{
                for body in ["A once","B once","C once"]{assert_eq!(room.messages.iter().filter(|m|m.row.text==body).count(),1);}
                let reopened=room.store.group_test_reopen();
                let read=reopened.group_restore(&room.meta).await.unwrap();
                assert_eq!(read.len(),if actor=="c"{3}else{4});
                assert!(read.iter().all(|(row,b)|!row.mine||!b.confirmed.is_empty()&&b.confirmed.is_subset(&b.targets)));
            }
            // Expired actual authorization cannot send even though transport is open.
            let expired:gc::Sync=serde_json::from_value(serde_json::json!({"workspace":"ws_test","presence":[],"invites":[],"groups":[],"server_unix":160})).unwrap();
            a.clock=Some(gc::Clock::from_sync(Instant::now(),&expired));
            assert!(a.send_text("a","must not send".into()).await.is_err());
            for room in [&mut a,&mut b,&mut c]{room.disconnect().await;}
            for r in [r1,r2,r3]{r.lock().await.stop().await.unwrap();}
        }).await.expect("bounded virtual group chat test timed out");
    }

    #[tokio::test]
    #[ignore = "only called by abrupt_partial_ack_restart with an isolated synthetic directory"]
    async fn abrupt_partial_ack_child() {
        let root = std::path::PathBuf::from(
            std::env::var_os("JIJI_GROUP_CRASH_TEST_DIR")
                .expect("isolated child directory required"),
        );
        let seed: [u8; 32] = std::fs::read(root.join("fixture-vault-key"))
            .unwrap()
            .try_into()
            .unwrap();
        let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Crash fixture","creator":"a","roster":["a","b","c"]})).unwrap();
        let (mut a, mut b, mut c) = (
            synthetic_room_with_seed(&root, &group, "a", &["a", "b", "c"], Some(seed)).await,
            synthetic_room(&root, &group, "b", &["a", "b", "c"]).await,
            synthetic_room(&root, &group, "c", &["a", "b", "c"]).await,
        );
        let (ab, ba, _r1) = vnet_pair("a", "b", 24).await;
        let (ac, ca, _r2) = vnet_pair("a", "c", 25).await;
        a.edges.insert("b".into(), ab);
        a.edges.insert("c".into(), ac);
        b.edges.insert("a".into(), ba);
        c.edges.insert("a".into(), ca);
        a.send_text("a", "one partial actual receipt".into())
            .await
            .unwrap();
        // B processes and genuinely acknowledges. C's actual channel is open
        // and in the immutable target set but C has not processed the frame.
        route_message(&mut a, "a", &mut b, "b").await;
        assert_eq!(a.pending.len(), 1);
        assert_eq!(
            a.messages[0].targets,
            BTreeSet::from(["b".into(), "c".into()])
        );
        assert_eq!(a.messages[0].confirmed, BTreeSet::from(["b".into()]));
        assert!(c.messages.is_empty());
        let durable = a.store.group_restore(&a.meta).await.unwrap();
        assert_eq!(durable.len(), 1);
        assert_eq!(durable[0].1.confirmed, BTreeSet::from(["b".into()]));
        // The parent kills this exact child while the send is still pending.
        // No leave, finalize, timeout, or graceful shutdown is executed.
        std::fs::write(root.join("partial.ready"), b"durable-one-actual-ack").unwrap();
        tokio::time::sleep(Duration::from_secs(60)).await;
        panic!("parent was expected to terminate the child");
    }
    #[tokio::test]
    async fn abrupt_partial_ack_restart() {
        use ring::rand::{SecureRandom, SystemRandom};
        let dir = tempfile::tempdir().unwrap();
        let mut seed = [0u8; 32];
        SystemRandom::new().fill(&mut seed).unwrap();
        std::fs::write(dir.path().join("fixture-vault-key"), seed).unwrap();
        struct Child(std::process::Child);
        impl Drop for Child {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let mut child = Child(
            std::process::Command::new(std::env::current_exe().unwrap())
                .arg("--ignored")
                .arg("--exact")
                .arg(format!(
                    "{}::abrupt_partial_ack_child",
                    module_path!().split_once("::").expect("test module path").1
                ))
                .env("JIJI_GROUP_CRASH_TEST_DIR", dir.path())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                if dir.path().join("partial.ready").exists() {
                    break;
                }
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "isolated partial receipt child ended before durable witness"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("isolated child did not reach actual ACK");
        assert!(child.0.try_wait().unwrap().is_none());
        child.0.kill().unwrap();
        assert!(!child.0.wait().unwrap().success());
        let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Crash fixture","creator":"a","roster":["a","b","c"]})).unwrap();
        let meta = Meta {
            database: "ws_test".into(),
            group,
            last_epoch: "a".repeat(64),
            recorded_at: SystemTime::now(),
        };
        let store = Archive::group_test_with_key(
            dir.path(),
            "synthetic-owner",
            Direct::group_v2("ws_test", "user:a", &meta.group.id).unwrap(),
            seed,
        );
        let read = store.group_restore(&meta).await.unwrap();
        assert_eq!(read.len(), 1);
        assert_eq!(read[0].0.text, "one partial actual receipt");
        assert_eq!(read[0].1.targets, BTreeSet::from(["b".into(), "c".into()]));
        assert_eq!(read[0].1.confirmed, BTreeSet::from(["b".into()]));
        assert!(!read[0].1.confirmed.contains("c"));
    }
    #[tokio::test]
    async fn actual_poll_revocation_keeps_healthy_edge_and_rejects_old_generation_receipt() {
        tokio::time::timeout(Duration::from_secs(20),async{
            let root=tempfile::tempdir().unwrap();
            let group:gc::Group=serde_json::from_value(serde_json::json!({"id":"f".repeat(64),"name":"Edge fixture","creator":"a","roster":["a","b","c"]})).unwrap();
            let(mut a,mut b,mut c)=(synthetic_room(root.path(),&group,"a",&["a","b","c"]).await,
                synthetic_room(root.path(),&group,"b",&["a","b","c"]).await,
                synthetic_room(root.path(),&group,"c",&["a","b","c"]).await);
            let(ab,ba,r1)=vnet_pair("a","b",26).await;let(ac,ca,r2)=vnet_pair("a","c",27).await;
            let old_chat=ab.chat.as_ref().unwrap().clone();let old_binding=ab.target_binding().unwrap();
            a.edges.insert("b".into(),ab);b.edges.insert("a".into(),ba);
            a.edges.insert("c".into(),ac);c.edges.insert("a".into(),ca);
            assert!(matches!(a.send_text("a","old send".into()).await.unwrap(),Response::Queued));
            assert_eq!(a.pending.len(),1);
            let (id,pending)=a.pending.iter().next().unwrap();
            assert_eq!(pending.row.id,*id);
            assert_eq!(pending.row.text,"old send");
            assert_eq!(pending.body.text,"old send");
            assert_eq!(pending.body.targets,BTreeSet::from(["b".into(),"c".into()]));
            assert!(pending.body.confirmed.is_empty());
            let id=id.clone();
            let frame=next_text(b.edges.get_mut("a").unwrap()).await;
            let received=b.edges["a"].target_binding().unwrap();
            b.handle_frame("b","a",&received,&frame).await.unwrap();
            let ack=next_text(a.edges.get_mut("b").unwrap()).await;
            let mut poll=synthetic_view(&group,"a",&["a","c"]);
            // A real negative membership view may shorten but never extend a
            // retained deadline (the poll response has no server clock).
            poll.joined.iter_mut().find(|s|s.member=="c").unwrap().lease_expires_unix=200;
            assert!(!a.apply_poll_view("a",poll).await);
            assert!(old_chat.termination_observer().is_terminated());
            assert_eq!(a.recipients("a",Instant::now()),BTreeSet::from(["c".into()]));
            assert_eq!(a.view.as_ref().unwrap().seat("c").unwrap().lease_expires_unix,160);
            a.handle_frame("a","b",&old_binding,&ack).await.unwrap();
            assert!(a.pending[&id].body.confirmed.is_empty());
            // Rejoined B presents a distinct actual transport and seat epoch;
            // it cannot acknowledge an earlier send addressed to the old edge.
            let (new_ab,mut new_ba,r3)=vnet_pair("a","b",28).await;
            let mut new_ab=new_ab;new_ab.peer_epoch="e".repeat(64);new_ab.attempt=2;new_ab.nonce="2".repeat(64);
            new_ba.attempt=2;new_ba.nonce="2".repeat(64);
            let mut next=synthetic_view(&group,"a",&["a","b","c"]);
            next.joined.iter_mut().find(|s|s.member=="b").unwrap().epoch="e".repeat(64);
            assert!(a.apply_poll_view("a",next.clone()).await);
            assert!(!a.edges.contains_key("b"));
            // Only an authenticated sync can authorize the new seat. The
            // fixture supplies that explicit positive view before attaching
            // the independently negotiated replacement data channel.
            a.view=Some(next);
            new_ba.chat.as_ref().unwrap().send_text(&ack).await.unwrap();
            a.edges.insert("b".into(),new_ab);
            let late=next_text(a.edges.get_mut("b").unwrap()).await;
            let new_binding=a.edges["b"].target_binding().unwrap();
            a.handle_frame("a","b",&new_binding,&late).await.unwrap();
            assert!(a.pending[&id].body.confirmed.is_empty());
            route_message(&mut a,"a",&mut c,"c").await;
            assert_eq!(a.pending[&id].body.confirmed,BTreeSet::from(["c".into()]));
            for room in [&mut a,&mut b,&mut c]{room.disconnect().await;}
            new_ba.close().await;
            for r in [r1,r2,r3]{r.lock().await.stop().await.unwrap();}
        }).await.expect("bounded revocation/edge fixture timeout");
    }
}
