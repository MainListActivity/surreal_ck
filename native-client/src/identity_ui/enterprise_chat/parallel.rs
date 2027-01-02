//! Workspace-scoped owner of independent chat workers. Each worker still verifies
//! its own membership, lease, handshake and encrypted direct archive.
use super::*;
use crate::collaboration::MessageId;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use tokio::sync::watch;

// Older JJCHAT1 peers answer P with an empty Q. Only another explicit probe,
// never the ordinary pong, authorizes the new frame family.
pub(super) const PROBE: &[u8] = b"JJCHAT1Pgroup/1";
pub(super) const PREFIX: &[u8] = b"JJCHAT1G";
const UNAVAILABLE: &str = "暂未开通";
const CLOSED: &str = "会话已关闭";
const BUSY: &str = "正在处理上一操作，请稍后重试";
type ResultOf<T> = Result<T, String>;
type Lane = u64;

fn group_restore_error(_error: &std::io::Error) -> String {
    #[cfg(target_os = "macos")]
    {
        crate::collaboration::history::restore_error(_error)
    }
    #[cfg(not(target_os = "macos"))]
    {
        "无法解锁群聊历史，请检查系统密钥库。原记录已保留。".into()
    }
}
#[derive(Clone, Default)]
pub(crate) struct Snapshot {
    pub local: String,
    pub directs: BTreeMap<Lane, Channel>,
    pub groups: BTreeMap<ConversationId, Group>,
    pub error: Option<String>,
}
#[derive(Clone)]
pub(crate) struct Channel {
    pub activity: Option<Activity>,
    pub peer: Option<String>,
    pub conversation: Option<ConversationId>,
    pub connected: bool,
    pub supports_group: bool,
    pub status: String,
    pub listening: bool,
    pub invitations: Vec<(String, String)>,
    pub messages: Vec<Message>,
}
#[derive(Clone, Default)]
pub(crate) struct Group {
    pub activity: Option<Activity>,
    pub members: Vec<String>,
    pub joined: BTreeSet<String>,
    pub messages: Vec<GroupMessage>,
    pub ready: bool,
}
#[derive(Clone)]
pub(crate) struct GroupMessage {
    pub sender: String,
    pub row: Message,
    pub confirmed: BTreeSet<String>,
}
pub(crate) enum Request {
    Listen { relay: bool },
    Invite(Lane, String),
    Accept(Lane, String),
    Reject(Lane, String),
    Send(ConversationId, String),
    Change(ConversationId, Change),
    Join(Vec<String>),
    Leave(ConversationId),
    Close(Lane),
}
#[derive(Debug)]
pub(crate) enum Response {
    Listening(Lane),
    Queued(MessageId),
    Joined(ConversationId),
    Accepted,
}
type Call = (Request, oneshot::Sender<ResultOf<Response>>);
pub(crate) struct Handle {
    calls: async_channel::Sender<Call>,
    pub updates: watch::Receiver<Snapshot>,
}
pub(in crate::identity_ui) struct Port {
    calls: async_channel::Receiver<Call>,
    updates: watch::Sender<Snapshot>,
}
pub(in crate::identity_ui) fn connect() -> (Action, Handle) {
    let (tx, calls) = async_channel::bounded(32);
    let (updates, rx) = watch::channel(Snapshot::default());
    (
        Action::Parallel(Port { calls, updates }),
        Handle {
            calls: tx,
            updates: rx,
        },
    )
}
impl Handle {
    pub async fn request(&self, r: Request) -> ResultOf<Response> {
        let (send, recv) = oneshot::channel();
        self.calls
            .try_send((r, send))
            .map_err(|e| if e.is_closed() { CLOSED } else { BUSY })?;
        recv.await.map_err(|_| CLOSED)?
    }
}

// Isolation-only receiver for UI fixtures. The actual Handle::request and
// watch contract is exercised without starting identity, transport or devices.
#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
impl Port {
    pub(in crate::identity_ui) async fn isolated_ui_request(
        &self,
    ) -> Option<(Request, oneshot::Sender<Result<Response, String>>)> {
        self.calls.recv().await.ok()
    }

    pub(in crate::identity_ui) fn isolated_ui_publish(&self, snapshot: Snapshot) {
        self.updates.send_replace(snapshot);
    }
}
#[derive(Serialize, Deserialize, Debug)]
enum Wire {
    Join(Vec<String>),
    Leave(ConversationId),
    Say(ConversationId, String, String),
    Ack(ConversationId, MessageId),
}
impl Wire {
    fn encode(&self) -> ResultOf<Vec<u8>> {
        let mut bytes = PREFIX.to_vec();
        serde_json::to_writer(&mut bytes, self).map_err(|_| UNAVAILABLE)?;
        if bytes.len() > MAX_TEXT_BYTES {
            return Err("群消息过长".into());
        }
        Ok(bytes)
    }
}
struct Peer {
    state: ViewState,
    slot: Slot,
    lease: Option<LeaseObserver>,
    supports: bool,
    tools: Vec<Event>,
}
impl Peer {
    fn connected(&self) -> bool {
        self.state.phase == ChatPhase::Connected
            && self.lease.as_ref().is_some_and(LeaseObserver::is_active)
    }
    fn queue(&self, action: Action) -> ResultOf<()> {
        self.slot
            .worker
            .as_ref()
            .ok_or(CLOSED)?
            .commands
            .try_send(action)
            .map_err(|_| BUSY.into())
    }
    fn view(&self) -> Channel {
        Channel {
            peer: self.state.peer.as_ref().map(|p| p.id.clone()),
            conversation: self.state.conversation_id().cloned(),
            connected: self.connected(),
            supports_group: self.connected() && self.supports,
            status: self.state.status.clone(),
            listening: self.state.can_choose(),
            invitations: self
                .state
                .invitations
                .iter()
                .map(|i| (i.id.clone(), i.sender.clone()))
                .collect(),
            activity: self.state.activity().cloned(),
            messages: self.state.messages.clone(),
        }
    }
}
#[derive(Default)]
struct InviteGate {
    pending: Option<Lane>,
    last: Option<std::time::Instant>,
}
impl InviteGate {
    fn available(&self) -> bool {
        self.pending.is_none()
            && self
                .last
                .is_none_or(|at| at.elapsed() >= Duration::from_secs(10))
    }
    fn finish(&mut self, lane: Lane) {
        if self.pending == Some(lane) {
            self.pending = None;
            self.last = Some(std::time::Instant::now());
        }
    }
}
struct Hub {
    gate: InviteGate,
    session: Arc<Session>,
    slug: String,
    members: Vec<MemberChoice>,
    events: async_channel::Sender<(u64, Event)>,
    next: Lane,
    peers: BTreeMap<Lane, Peer>,
    state: Snapshot,
    stores: BTreeMap<ConversationId, Archive>,
}
pub(super) fn roster(
    mut ids: Vec<String>,
    local: &str,
    sender: &str,
    members: &[MemberChoice],
) -> ResultOf<Vec<String>> {
    ids.sort();
    if !(3..=8).contains(&ids.len())
        || ids.windows(2).any(|p| p[0] == p[1])
        || !ids.iter().any(|i| i == local)
        || !ids.iter().any(|i| i == sender)
        || !ids
            .iter()
            .all(|id| members.iter().any(|m| !m.pending && m.id == *id))
    {
        return Err("群成员不在当前可用成员列表中或人数无效".into());
    }
    Ok(ids)
}
fn nonce() -> ResultOf<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}
fn group_row(store: &Archive, sender: &str, nonce: &str, text: String) -> ResultOf<Message> {
    if nonce.len() != 32
        || !nonce.bytes().all(|b| b.is_ascii_hexdigit())
        || text.trim().is_empty()
        || text.len() > 8192
    {
        return Err("群消息格式无效".into());
    }
    Ok(Message {
        id: store.direct.group_message(sender, nonce),
        mine: sender == store.direct.local,
        text,
        delivery: Delivery::Sent,
        at: std::time::SystemTime::now(),
    })
}
// Sender is taken from the authenticated channel, never from the incoming body.
// The sender/body pair lives inside the existing authenticated on-disk envelope.
async fn persist(store: &Archive, sender: &str, mut row: Message) -> ResultOf<(Message, Activity)> {
    let text = std::mem::take(&mut row.text);
    row.text = serde_json::to_string(&(sender, &text)).map_err(|_| UNAVAILABLE)?;
    if row.text.len() > 16384 {
        return Err("群消息过长".into());
    }
    row.delivery = Delivery::Sent;
    let (mut saved, state) = store.record(row).await.map_err(|_| "群聊记录保存失败")?;
    saved.text = text;
    Ok((saved, state))
}
fn append(group: &mut Group, message: GroupMessage) {
    if !group.messages.iter().any(|m| m.row.id == message.row.id) {
        group.messages.push(message);
        if group.messages.len() > first_screen::MESSAGE_LIMIT {
            group.messages.remove(0);
        }
    }
}
impl Group {
    fn accepts(&self, peer: &str) -> bool {
        self.ready
            && self.joined.contains(peer)
            && self.members.iter().all(|id| self.joined.contains(id))
    }
    fn detach(&mut self, peer: &str) {
        if self.joined.remove(peer) {
            self.ready = false;
            fail_pending(self);
        }
    }
}
impl Snapshot {
    fn conversations(
        &self,
    ) -> impl Iterator<Item = (&ConversationId, &Activity, Option<std::time::SystemTime>)> {
        self.directs
            .values()
            .filter_map(|channel| {
                Some((
                    channel.conversation.as_ref()?,
                    channel.activity.as_ref()?,
                    channel.messages.last().map(|m| m.at),
                ))
            })
            .chain(self.groups.iter().filter_map(|(id, group)| {
                Some((
                    id,
                    group.activity.as_ref()?,
                    group.messages.last().map(|m| m.row.at),
                ))
            }))
    }
    pub fn ordered(&self) -> Vec<ConversationId> {
        let mut rows = self.conversations().collect::<Vec<_>>();
        rows.sort_by_key(|(id, a, time)| (!a.pinned, std::cmp::Reverse(*time), *id));
        rows.into_iter().map(|(id, _, _)| id.clone()).collect()
    }
    pub fn unread_total(&self) -> u64 {
        self.conversations()
            .fold(0u64, |n, (_, a, _)| n.saturating_add(a.unread))
    }
    pub fn badge_total(&self) -> u64 {
        self.conversations()
            .filter(|(_, a, _)| !a.muted)
            .fold(0u64, |n, (_, a, _)| n.saturating_add(a.unread))
    }
}
impl Hub {
    fn endpoint(&self, id: &str) -> ResultOf<&Peer> {
        self.peers
            .values()
            .find(|p| {
                p.connected() && p.supports && p.state.peer.as_ref().is_some_and(|m| m.id == id)
            })
            .ok_or_else(|| UNAVAILABLE.into())
    }
    fn broadcast(&self, ids: &[String], wire: Wire) -> ResultOf<()> {
        let bytes = wire.encode()?;
        let mut channels = Vec::new();
        for id in ids.iter().filter(|i| **i != self.state.local) {
            let peer = self.endpoint(id)?;
            if peer.slot.worker.as_ref().ok_or(CLOSED)?.commands.is_full() {
                return Err(BUSY.into());
            }
            channels.push(peer);
        }
        for peer in channels {
            peer.queue(Action::GroupFrame(bytes.clone()))?
        }
        Ok(())
    }
    fn update(&mut self) {
        self.state.directs = self.peers.iter().map(|(n, p)| (*n, p.view())).collect();
        let active: BTreeSet<_> = self
            .state
            .directs
            .values()
            .filter(|c| c.supports_group)
            .filter_map(|c| c.peer.clone())
            .chain([self.state.local.clone()])
            .collect();
        for group in self.state.groups.values_mut() {
            group.ready = group
                .members
                .iter()
                .all(|id| group.joined.contains(id) && active.contains(id));
        }
    }
    fn listen(&mut self, relay: bool) -> ResultOf<Response> {
        if self.peers.len() >= 8 {
            return Err("已达并行通道上限".into());
        }
        self.next = self.next.checked_add(1).ok_or(UNAVAILABLE)?;
        let lane = self.next;
        let (commands, rx) = async_channel::bounded(16);
        let (stop, done) = oneshot::channel();
        let task = tokio::spawn(run(
            1,
            lane,
            self.session.clone(),
            self.slug.clone(),
            self.members.clone(),
            self.events.clone(),
            rx,
            done,
            relay,
            true,
        ));
        let mut state = ViewState::default();
        state.enable();
        state.generation = lane;
        self.peers.insert(
            lane,
            Peer {
                state,
                slot: Slot {
                    worker: Some(Worker {
                        generation: lane,
                        commands,
                        stop,
                        task,
                    }),
                    ..Slot::default()
                },
                lease: None,
                supports: false,
                tools: Vec::new(),
            },
        );
        Ok(Response::Listening(lane))
    }
    fn start(&mut self, lane: Lane, member: String, action: Action) -> ResultOf<Response> {
        let target = self
            .members
            .iter()
            .find(|m| m.id == member && !m.pending)
            .ok_or(UNAVAILABLE)?;
        if self
            .peers
            .values()
            .any(|p| p.state.peer.as_ref().is_some_and(|m| m.id == member))
            || member == self.state.local
        {
            return Err("该成员已有会话或不能邀请自己".into());
        }
        let p = self.peers.get_mut(&lane).ok_or(CLOSED)?;
        if !p.state.can_choose() {
            return Err(BUSY.into());
        }
        let inviting = matches!(action, Action::Invite(_));
        if inviting && !self.gate.available() {
            return Err("上一邀请仍在处理或未满 10 秒，请稍后再邀请。".into());
        }
        p.queue(action)?;
        if inviting {
            self.gate.pending = Some(lane);
        }
        p.state.select_peer(target.clone());
        p.state.busy = true;
        Ok(Response::Accepted)
    }
    fn identify(&self, ids: &[String]) -> ResultOf<Direct> {
        Ok(Direct::group(
            self.session.database().ok_or(CLOSED)?,
            &self.state.local,
            ids,
        ))
    }
    async fn join(&mut self, ids: Vec<String>) -> ResultOf<Response> {
        let ids = roster(ids, &self.state.local, &self.state.local, &self.members)?;
        let direct = self.identify(&ids)?;
        let cid = direct.conversation.clone();
        if self.state.groups.len() >= 32 && !self.state.groups.contains_key(&cid) {
            return Err(BUSY.into());
        }
        for id in ids.iter().filter(|i| **i != self.state.local) {
            self.endpoint(id)?;
        }
        if !self.stores.contains_key(&cid) {
            let root = crate::startup::private_data_dir().ok_or(UNAVAILABLE)?;
            let store = Archive::new(&root, self.session.subject(), direct);
            let rows = store
                .restore()
                .await
                .map_err(|error| group_restore_error(&error))?;
            let mut restored = Vec::new();
            for mut row in rows {
                let (sender, text): (String, String) =
                    serde_json::from_str(&row.text).map_err(|_| "群聊记录无效")?;
                if !ids.contains(&sender) || row.mine != (sender == self.state.local) {
                    return Err("群聊成员不匹配".into());
                }
                row.text = text;
                let confirmed = if row.mine {
                    ids.iter().filter(|i| **i != sender).cloned().collect()
                } else {
                    BTreeSet::new()
                };
                restored.push(GroupMessage {
                    sender,
                    row,
                    confirmed,
                });
            }
            let group = self.state.groups.entry(cid.clone()).or_default();
            group.members = ids.clone();
            group.activity = Some(store.activity().await.map_err(|_| "群聊状态无法读取")?);
            group.messages = restored;
            self.stores.insert(cid.clone(), store);
        }
        self.broadcast(&ids, Wire::Join(ids.clone()))?;
        self.state
            .groups
            .get_mut(&cid)
            .ok_or(CLOSED)?
            .joined
            .insert(self.state.local.clone());
        Ok(Response::Joined(cid))
    }
    fn send(&mut self, cid: ConversationId, text: String) -> ResultOf<Response> {
        if let Some(p) = self
            .peers
            .values_mut()
            .find(|p| p.state.conversation_id() == Some(&cid))
        {
            if !p.connected() {
                return Err(CLOSED.into());
            }
            p.state.draft = text;
            let action = p.state.prepare_send(None).ok_or(BUSY)?;
            let Action::Send(_, row) = &action else {
                return Err(BUSY.into());
            };
            let id = row.id.clone();
            if let Err(e) = p.queue(action) {
                first_screen::failed(&mut p.state.messages);
                return Err(e);
            }
            p.state.busy = true;
            return Ok(Response::Queued(id));
        }
        let group = self
            .state
            .groups
            .get(&cid)
            .filter(|g| g.ready)
            .ok_or(UNAVAILABLE)?;
        if group
            .messages
            .iter()
            .any(|m| m.row.mine && m.row.delivery == Delivery::Sending)
        {
            return Err(BUSY.into());
        }
        let nonce = nonce()?;
        let mut row = group_row(
            self.stores.get(&cid).ok_or(CLOSED)?,
            &self.state.local,
            &nonce,
            text.clone(),
        )?;
        self.broadcast(&group.members, Wire::Say(cid.clone(), nonce, text))?;
        row.delivery = Delivery::Sending;
        let id = row.id.clone();
        append(
            self.state.groups.get_mut(&cid).ok_or(CLOSED)?,
            GroupMessage {
                sender: self.state.local.clone(),
                row,
                confirmed: BTreeSet::new(),
            },
        );
        Ok(Response::Queued(id))
    }
    async fn input(&mut self, peer: String, bytes: &[u8]) -> ResultOf<()> {
        self.endpoint(&peer)?;
        let wire = serde_json::from_slice(bytes.strip_prefix(PREFIX).ok_or(UNAVAILABLE)?)
            .map_err(|_| "群聊帧无效")?;
        match wire {
            Wire::Join(ids) => {
                let ids = roster(ids, &self.state.local, &peer, &self.members)?;
                let cid = self.identify(&ids)?.conversation;
                if self.state.groups.len() >= 32 && !self.state.groups.contains_key(&cid) {
                    return Err(BUSY.into());
                }
                let group = self.state.groups.entry(cid).or_default();
                group.members = ids;
                group.joined.insert(peer);
            }
            Wire::Leave(cid) => {
                if let Some(g) = self.state.groups.get_mut(&cid) {
                    g.detach(&peer);
                }
            }
            Wire::Say(cid, nonce, text) => {
                let group = self
                    .state
                    .groups
                    .get_mut(&cid)
                    .filter(|g| g.accepts(&peer))
                    .ok_or(UNAVAILABLE)?;
                let store = self.stores.get(&cid).ok_or(CLOSED)?;
                let row = group_row(store, &peer, &nonce, text)?;
                let (row, state) = persist(store, &peer, row).await?;
                group.activity = Some(state);
                let id = row.id.clone();
                append(
                    group,
                    GroupMessage {
                        sender: peer.clone(),
                        row,
                        confirmed: BTreeSet::new(),
                    },
                );
                self.endpoint(&peer)?
                    .queue(Action::GroupFrame(Wire::Ack(cid, id).encode()?))?;
            }
            Wire::Ack(cid, id) => {
                let group = self
                    .state
                    .groups
                    .get_mut(&cid)
                    .filter(|g| g.joined.contains(&peer))
                    .ok_or(UNAVAILABLE)?;
                if let Some(m) = group
                    .messages
                    .iter_mut()
                    .find(|m| m.row.mine && m.row.id == id && m.row.delivery == Delivery::Sending)
                {
                    m.confirmed.insert(peer);
                    if m.confirmed.len() + 1 == group.members.len() {
                        let store = self.stores.get(&cid).ok_or(CLOSED)?;
                        m.row = persist(store, &self.state.local, m.row.clone()).await?.0;
                    }
                }
            }
        }
        Ok(())
    }
    fn detached(&mut self, peer: &str) {
        for group in self.state.groups.values_mut() {
            group.detach(peer);
        }
    }
    async fn command(&mut self, r: Request) -> ResultOf<Response> {
        match r {
            Request::Listen { relay } => self.listen(relay),
            Request::Invite(lane, member) => {
                self.start(lane, member.clone(), Action::Invite(member))
            }
            Request::Accept(lane, id) => {
                let peer = self
                    .peers
                    .get(&lane)
                    .and_then(|p| p.state.invitations.iter().find(|i| i.id == id))
                    .ok_or(CLOSED)?
                    .sender
                    .clone();
                self.start(lane, peer, Action::Accept(id))
            }
            Request::Reject(lane, id) => {
                let p = self.peers.get_mut(&lane).ok_or(CLOSED)?;
                if !p.state.can_choose() || !p.state.invitations.iter().any(|i| i.id == id) {
                    return Err(UNAVAILABLE.into());
                }
                p.queue(Action::Reject(id))?;
                p.state.busy = true;
                Ok(Response::Accepted)
            }
            Request::Send(cid, text) => self.send(cid, text),
            Request::Change(cid, change) => {
                if let Some(p) = self
                    .peers
                    .values()
                    .find(|p| p.connected() && p.state.conversation_id() == Some(&cid))
                {
                    p.queue(Action::Change(cid, change))?;
                } else {
                    let group = self
                        .state
                        .groups
                        .get_mut(&cid)
                        .filter(|g| g.joined.contains(&self.state.local))
                        .ok_or(UNAVAILABLE)?;
                    let store = self.stores.get(&cid).ok_or(CLOSED)?;
                    group.activity =
                        Some(store.change(change).await.map_err(|_| "群聊状态保存失败")?);
                }
                Ok(Response::Accepted)
            }
            Request::Join(ids) => self.join(ids).await,
            Request::Leave(cid) => {
                let group = self.state.groups.remove(&cid).ok_or(CLOSED)?;
                self.stores.remove(&cid);
                for id in group.members.iter().filter(|id| **id != self.state.local) {
                    if let Ok(p) = self.endpoint(id) {
                        p.queue(Action::GroupFrame(Wire::Leave(cid.clone()).encode()?))?;
                    }
                }
                Ok(Response::Accepted)
            }
            Request::Close(lane) => {
                let p = self.peers.get_mut(&lane).ok_or(CLOSED)?;
                let warning = shutdown(&mut p.slot).await?;
                let peer = p.state.peer.clone();
                self.peers.remove(&lane);
                self.gate.finish(lane);
                if let Some(m) = peer {
                    self.detached(&m.id);
                }
                self.state.error = warning;
                Ok(Response::Accepted)
            }
        }
    }
    async fn event(&mut self, ev: Event) -> ResultOf<()> {
        let (lane, u) = match ev {
            Event::Chat(lane, u) => (lane, u),
            #[cfg(feature = "experimental-enterprise-media")]
            e @ Event::MediaTools(lane, ..) => {
                if let Some(p) = self.peers.get_mut(&lane) {
                    p.tools.retain(|e| !matches!(e, Event::MediaTools(..)));
                    p.tools.push(e);
                }
                return Ok(());
            }
            #[cfg(feature = "experimental-enterprise-files")]
            e @ Event::FileTools(lane, ..) => {
                if let Some(p) = self.peers.get_mut(&lane) {
                    p.tools.retain(|e| !matches!(e, Event::FileTools(..)));
                    p.tools.push(e);
                }
                return Ok(());
            }
            _ => return Ok(()),
        };
        let Some(p) = self.peers.get_mut(&lane) else {
            return Ok(());
        };
        if matches!(u, Update::Negotiating(_) | Update::Stopped(..)) {
            self.gate.finish(lane);
        }
        match &u {
            Update::Listening(id) => {
                if !self.state.local.is_empty() && self.state.local != *id {
                    return Err("成员身份已变化".into());
                }
                self.state.local = id.clone();
            }
            Update::SupportsGroup => p.supports = true,
            Update::GroupFrame(bytes) => {
                let peer = p.state.peer.as_ref().ok_or(CLOSED)?.id.clone();
                return self.input(peer, bytes).await;
            }
            Update::Open(lease) => p.lease = Some(lease.clone()),
            Update::Stopped(..) | Update::Recovering => {
                if matches!(u, Update::Stopped(..)) {
                    p.state.messages.clear();
                    p.state.direct = None;
                }
                p.lease = None;
                p.supports = false;
                p.tools.clear();
                if let Some(m) = &p.state.peer {
                    let peer = m.id.clone();
                    p.state.apply(lane, u);
                    self.detached(&peer);
                    return Ok(());
                }
            }
            _ => {}
        }
        p.state.apply(lane, u);
        Ok(())
    }
}
fn fail_pending(group: &mut Group) {
    for m in &mut group.messages {
        if m.row.mine && m.row.delivery == Delivery::Sending {
            m.row.delivery = Delivery::Failed;
        }
    }
}
pub(super) async fn serve(
    port: Port,
    session: Arc<Session>,
    slug: String,
    members: Vec<MemberChoice>,
    mut stop: oneshot::Receiver<()>,
) -> ResultOf<Option<String>> {
    let (events, rx) = async_channel::bounded(128);
    let mut hub = Hub {
        gate: InviteGate::default(),
        session,
        slug,
        members,
        events,
        next: 0,
        peers: BTreeMap::new(),
        state: Snapshot::default(),
        stores: BTreeMap::new(),
    };
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        if hub.session.ensure_current().is_err() {
            break;
        }
        // A revoked peer must not take unrelated authorized conversations down.
        let mut revoked = Vec::new();
        for peer in hub.peers.values_mut() {
            if peer.lease.as_ref().is_some_and(|lease| !lease.is_active()) {
                peer.lease = None;
                peer.supports = false;
                peer.state.messages.clear();
                if let Some(member) = &peer.state.peer {
                    revoked.push(member.id.clone())
                }
            }
        }
        if !revoked.is_empty() {
            for id in revoked {
                hub.detached(&id);
            }
            hub.update();
            if port.updates.send(hub.state.clone()).is_err() {
                break;
            }
        }
        tokio::select! {
            _=&mut stop=>break,
            _=tick.tick()=>{
                let mut changed=false;
                for g in hub.state.groups.values_mut(){
                    if g.messages.iter().any(|m|m.row.delivery==Delivery::Sending&&m.row.at.elapsed().is_ok_and(|d|d>Duration::from_secs(30))){
                        fail_pending(g);changed=true;
                    }
                }
                if !changed{continue}
            }
            call=port.calls.recv()=>{
                let Ok((request,reply))=call else{break};
                let result=hub.command(request).await;
                let _=reply.send(result);
            }
            event=rx.recv()=>{
                let Ok((_,ev))=event else{break};
                if let Err(e)=hub.event(ev).await{hub.state.error=Some(e);}
            }
        }
        hub.update();
        if port.updates.send(hub.state.clone()).is_err() {
            break;
        }
    }
    port.updates.send_replace(Snapshot::default());
    rx.close();
    drop(rx);
    let mut result = Ok(None);
    for p in hub.peers.values_mut() {
        match shutdown(&mut p.slot).await {
            Err(e) => result = Err(e),
            Ok(Some(w)) if result.is_ok() => result = Ok(Some(w)),
            _ => {}
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn muted_groups_still_count_unread_and_pin_is_stable() {
        let mut state = Snapshot::default();
        let one = Direct::group("db", "a", &ids("abc")).conversation;
        let two = Direct::group("db", "a", &ids("abd")).conversation;
        let mut a = Activity::default();
        a.unread = 2;
        let mut b = a.clone();
        b.pinned = true;
        b.muted = true;
        b.unread = 4;
        state.groups.insert(
            one.clone(),
            Group {
                activity: Some(a),
                ..Group::default()
            },
        );
        state.groups.insert(
            two.clone(),
            Group {
                activity: Some(b),
                ..Group::default()
            },
        );
        assert_eq!(state.ordered(), [two, one]);
        assert_eq!(state.unread_total(), 6);
        assert_eq!(state.badge_total(), 2);
    }
    #[test]
    fn invite_cooldown_covers_parallel_lanes() {
        let mut gate = InviteGate::default();
        assert!(gate.available());
        gate.pending = Some(1);
        gate.finish(2);
        assert!(!gate.available());
        gate.finish(1);
        assert!(!gate.available());
        gate.last = Some(std::time::Instant::now() - Duration::from_secs(11));
        assert!(gate.available());
    }
    fn members() -> Vec<MemberChoice> {
        ["a", "b", "c", "d"]
            .into_iter()
            .map(|id| MemberChoice {
                id: id.into(),
                name: "相同姓名".into(),
                pending: id == "d",
            })
            .collect()
    }
    fn ids(s: &str) -> Vec<String> {
        s.chars().map(|c| c.to_string()).collect()
    }
    #[test]
    fn every_member_must_confirm_before_group_text() {
        let mut group = Group {
            members: ids("abc"),
            joined: ids("ab").into_iter().collect(),
            ..Group::default()
        };
        assert!(!group.accepts("b"));
        group.joined.insert("c".into());
        group.ready = true;
        assert!(group.accepts("b"));
        assert!(!group.accepts("outsider"));
        group.detach("outsider");
        assert!(group.ready);
        group.detach("c");
        assert!(!group.accepts("b"));
    }
    #[test]
    fn canonical_membership_requires_both_authenticated_endpoints() {
        assert_eq!(
            roster(ids("cba"), "a", "b", &members()).unwrap(),
            ids("abc")
        );
        for invalid in ["ab", "abb", "abd", "abz", "abcabc"] {
            assert!(roster(ids(invalid), "a", "b", &members()).is_err())
        }
        assert!(roster(ids("abc"), "z", "b", &members()).is_err());
        assert!(roster(ids("abc"), "a", "z", &members()).is_err());
        let a = Direct::group("db", "a", &ids("abc"));
        let c = Direct::group("db", "c", &ids("abc"));
        assert_eq!(a.conversation, c.conversation);
        assert_ne!(
            a.conversation,
            Direct::group("other", "a", &ids("abc")).conversation
        );
        assert_ne!(
            a.conversation,
            Direct::new("db", "a", "b", "first").unwrap().conversation
        );
        assert_eq!(a.group_message("a", "1"), c.group_message("a", "1"));
        assert_ne!(a.group_message("a", "1"), c.group_message("b", "1"));
    }
    #[test]
    fn legacy_ping_pong_never_enables_groups_or_consumes_message_numbers() {
        let mut legacy = Link::default();
        legacy.ready = true;
        let Some(Effect::Reply(q)) = legacy.input(PROBE) else {
            panic!()
        };
        assert_eq!(q, b"JJCHAT1Q");
        assert_ne!(q, PROBE);
        assert!(matches!(legacy.input(&q), Some(Effect::Ignore)));
        assert_eq!(legacy.next_sequence(), Some(1));
        assert!(legacy.queue(3, "原有单聊".into()));
    }
    #[test]
    fn duplicate_delivery_and_incomplete_receipts_are_not_success() {
        let dir = tempfile::tempdir().unwrap();
        let archive = Archive::new(dir.path(), "subject", Direct::group("db", "a", &ids("abc")));
        let nonce = nonce().unwrap();
        let mut row = group_row(&archive, "a", &nonce, "test".into()).unwrap();
        row.delivery = Delivery::Sending;
        let mut group = Group::default();
        let message = GroupMessage {
            sender: "a".into(),
            row,
            confirmed: BTreeSet::from(["b".to_owned()]),
        };
        append(&mut group, message.clone());
        append(&mut group, message);
        assert_eq!(group.messages.len(), 1);
        fail_pending(&mut group);
        assert_eq!(group.messages[0].row.delivery, Delivery::Failed);
        assert_eq!(group.messages[0].confirmed.len(), 1);
        assert!(group_row(&archive, "a", "invalid", "test".into()).is_err());
        assert!(group_row(&archive, "a", &nonce, " ".into()).is_err());
        assert!(
            Wire::Say(
                archive.direct.conversation.clone(),
                nonce,
                "x".repeat(MAX_TEXT_BYTES)
            )
            .encode()
            .is_err()
        );
    }
}
