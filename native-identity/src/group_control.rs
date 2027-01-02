//! 127 专用短期群控制。每个工作区由一个后台协调器独占连接；
/// 不接受任意 SQL、不在日志/Debug 中暴露群元数据、连续性代号或 SDP。
use crate::{
    members::{connect_authenticated, rpc_outcome, DatabaseSocket},
    IdentityClient, IdentityError, Session, SurrealConfig,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use zeroize::Zeroizing;

const IDENTITY: &str = include_str!("../sql/signal-identity.surql");
const CAPABILITY: &str = "RETURN fn::group_control_capability();";
const CALL: &str = "RETURN fn::group_control_call($op, $input);";
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("group control unavailable")]
    Unavailable,
    #[error("group or invitation unavailable")]
    RoomUnavailable,
    #[error("group control denied")]
    Denied,
    #[error("workspace read only")]
    ReadOnly,
    #[error("group control state changed")]
    Conflict,
    #[error("group control rate limited")]
    RateLimited,
    #[error("group response binding mismatch")]
    Binding,
    #[error("group operation outcome uncertain")]
    Uncertain,
    #[error("group control connection closed")]
    Closed,
}
pub type Result<T> = std::result::Result<T, Error>;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Capability {
    Supported,
    Unsupported,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Pending,
    Accepted,
    Rejected,
    Revoked,
    Expired,
    Unavailable,
    Left,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    Direct,
    Relay,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub creator: String,
    pub roster: Vec<String>,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Seat {
    pub member: String,
    pub epoch: String,
    pub lease_expires_unix: u64,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outgoing {
    pub member: String,
    pub state: State,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct View {
    pub group: Group,
    pub revision: u64,
    pub joined: Vec<Seat>,
    pub own_state: State,
    pub outgoing: Option<Vec<Outgoing>>,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Presence {
    pub member: String,
    pub online: bool,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Invite {
    pub group: Group,
    pub expires_unix: u64,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Unavailable {
    pub id: String,
    status: String,
}
#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum GroupStatus {
    View(View),
    Unavailable(Unavailable),
}
impl GroupStatus {
    pub fn id(&self) -> &str {
        match self {
            Self::View(v) => &v.group.id,
            Self::Unavailable(v) => &v.id,
        }
    }
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sync {
    pub workspace: String,
    pub presence: Vec<Presence>,
    pub invites: Vec<Invite>,
    pub groups: Vec<GroupStatus>,
    pub server_unix: u64,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Signal {
    pub room: String,
    pub wire_id: String,
    pub sender: String,
    pub recipient: String,
    pub sender_epoch: String,
    pub recipient_epoch: String,
    pub attempt: u32,
    pub nonce: String,
    pub route: Route,
    pub offer: Option<String>,
    pub offer_hash: String,
    pub answer: Option<String>,
    pub answer_hash: Option<String>,
    pub expires_unix: u64,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Poll {
    pub group: View,
    pub signals: Vec<Signal>,
}

/// The continuity proof is never accepted from a peer or written to the archive.
pub struct Proof(Zeroizing<String>);
impl Proof {
    pub fn new() -> Result<Self> {
        Ok(Self(Zeroizing::new(random_id()?)))
    }
    fn expose(&self) -> &str {
        self.0.as_str()
    }
}
pub fn random_id() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut buf = [0u8; 32];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| Error::Unavailable)?;
    Ok(buf.iter().map(|v| format!("{v:02x}")).collect())
}
pub fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}
pub fn member_key(record: &str) -> Option<&str> {
    let key = record.strip_prefix("user:")?;
    let key = key
        .strip_prefix('⟨')
        .and_then(|v| v.strip_suffix('⟩'))
        .or_else(|| key.strip_prefix('`').and_then(|v| v.strip_suffix('`')))
        .unwrap_or(key);
    valid_key(key).then_some(key)
}
pub fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn unique<'a>(keys: impl IntoIterator<Item = &'a str>) -> bool {
    let mut seen = BTreeSet::new();
    keys.into_iter().all(|x| seen.insert(x))
}
impl Group {
    pub fn validate(&self, actor: &str) -> Result<()> {
        if !valid_id(&self.id)
            || self.name.trim() != self.name
            || !(1..=80).contains(&self.name.chars().count())
            || !(3..=8).contains(&self.roster.len())
            || !unique(self.roster.iter().map(String::as_str))
            || !self.roster.iter().all(|x| valid_key(x))
            || !self.roster.iter().any(|x| x == actor)
            || !self.roster.iter().any(|x| x == &self.creator)
        {
            return Err(Error::Binding);
        }
        Ok(())
    }
}
impl View {
    pub fn validate(&self, actor: &str) -> Result<()> {
        self.group.validate(actor)?;
        if self.own_state != State::Accepted
            || self.revision == 0
            || !self.joined.iter().any(|s| s.member == actor)
            || self.joined.len() > 8
            || !unique(self.joined.iter().map(|s| s.member.as_str()))
            || !unique(self.joined.iter().map(|s| s.epoch.as_str()))
            || self.joined.iter().any(|s| {
                !self.group.roster.contains(&s.member)
                    || !valid_id(&s.epoch)
                    || s.lease_expires_unix == 0
            })
        {
            return Err(Error::Binding);
        }
        match &self.outgoing {
            Some(rows)
                if self.group.creator == actor
                    && rows.len() + 1 == self.group.roster.len()
                    && unique(rows.iter().map(|v| v.member.as_str()))
                    && rows
                        .iter()
                        .all(|v| v.member != actor && self.group.roster.contains(&v.member)) => {}
            None if self.group.creator != actor => {}
            _ => return Err(Error::Binding),
        }
        Ok(())
    }
    pub fn seat(&self, member: &str) -> Option<&Seat> {
        self.joined.iter().find(|v| v.member == member)
    }
}
fn validate_sync(
    value: &mut Sync,
    db: &str,
    actor: &str,
    members: &[String],
    rooms: &[(&str, &Proof)],
) -> Result<()> {
    if value.workspace != db
        || value.server_unix == 0
        || value.presence.len() > members.len()
        || !unique(value.presence.iter().map(|v| v.member.as_str()))
        || value.presence.iter().any(|v| !members.contains(&v.member))
        || value.invites.len() > 64
        || !unique(value.invites.iter().map(|v| v.group.id.as_str()))
        || value.groups.len() != rooms.len()
        || !unique(value.groups.iter().map(GroupStatus::id))
        || value
            .groups
            .iter()
            .any(|v| !rooms.iter().any(|r| r.0 == v.id()))
    {
        return Err(Error::Binding);
    }
    for invite in &value.invites {
        invite.group.validate(actor)?;
        if invite.group.creator == actor
            || invite.expires_unix < value.server_unix
            || invite.expires_unix - value.server_unix > 120
        {
            return Err(Error::Binding);
        }
    }
    for g in &value.groups {
        match g {
            GroupStatus::View(v) => {
                v.validate(actor)?;
                if v.joined.iter().any(|s| {
                    s.lease_expires_unix < value.server_unix
                        || (s.member == actor && s.lease_expires_unix == value.server_unix)
                        || s.lease_expires_unix - value.server_unix > 60
                }) {
                    return Err(Error::Binding);
                }
            }
            GroupStatus::Unavailable(v) if v.status == "unavailable" => {}
            _ => return Err(Error::Binding),
        }
    }
    // The server checks precise timestamps but serializes whole seconds.
    // Validate the complete response first, then discard anything rounding
    // down to "now". Never grant a fractional second or salvage our own seat.
    let now = value.server_unix;
    value.invites.retain(|i| i.expires_unix > now);
    for group in &mut value.groups {
        if let GroupStatus::View(v) = group {
            v.joined.retain(|seat| seat.lease_expires_unix > now);
        }
    }
    Ok(())
}
pub fn data_sdp_hash(raw: &str, kind: &str) -> Result<String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Sdp {
        #[serde(rename = "type")]
        kind: String,
        sdp: String,
    }
    if raw.len() > 49152 || !raw.is_ascii() {
        return Err(Error::Binding);
    }
    let v: Sdp = serde_json::from_str(raw).map_err(|_| Error::Binding)?;
    let media = v
        .sdp
        .split("\r\n")
        .filter(|l| l.starts_with("m="))
        .collect::<Vec<_>>();
    if v.kind != kind
        || !v.sdp.starts_with("v=0\r\n")
        || media.len() != 1
        || !media[0].starts_with("m=application ")
        || !media[0].contains("DTLS/SCTP")
        || !v.sdp.contains("\r\na=fingerprint:sha-256 ")
        || !v.sdp.contains("\r\na=ice-ufrag:")
        || !v.sdp.contains("\r\na=ice-pwd:")
    {
        return Err(Error::Binding);
    }
    Ok(format!("{:x}", Sha256::digest(raw.as_bytes())))
}
fn validate_signal(s: &Signal, group: &View, actor: &str) -> Result<()> {
    if s.room != group.group.id
        || s.sender >= s.recipient
        || (actor != s.sender && actor != s.recipient)
        || group
            .seat(&s.sender)
            .is_none_or(|v| v.epoch != s.sender_epoch || s.expires_unix > v.lease_expires_unix)
        || group
            .seat(&s.recipient)
            .is_none_or(|v| v.epoch != s.recipient_epoch || s.expires_unix > v.lease_expires_unix)
        || s.attempt == 0
        || !valid_id(&s.nonce)
        || !valid_id(&s.offer_hash)
        || s.expires_unix == 0
    {
        return Err(Error::Binding);
    }
    let wire = format!(
        "{}:{}:{}:{}:{}",
        s.room, s.sender_epoch, s.recipient_epoch, s.attempt, s.nonce
    );
    if format!("{:x}", Sha256::digest(wire.as_bytes())) != s.wire_id {
        return Err(Error::Binding);
    }
    if actor == s.recipient {
        if s.offer
            .as_ref()
            .map(|v| data_sdp_hash(v, "offer"))
            .transpose()?
            .as_deref()
            != Some(s.offer_hash.as_str())
            || s.answer.is_some()
        {
            return Err(Error::Binding);
        }
        if s.answer_hash.as_ref().is_some_and(|h| !valid_id(h)) {
            return Err(Error::Binding);
        }
    } else {
        if s.offer.is_some() {
            return Err(Error::Binding);
        }
        match (&s.answer, &s.answer_hash) {
            (None, None) => {}
            (Some(a), Some(h)) if data_sdp_hash(a, "answer")? == *h => {}
            _ => return Err(Error::Binding),
        }
    }
    Ok(())
}
fn missing_capability(v: &Value) -> bool {
    let d = v.get("details");
    (v.get("kind").and_then(Value::as_str) == Some("NotFound")
        && d.and_then(|v| v.get("kind")).and_then(Value::as_str) == Some("Function")
        && d.and_then(|v| v.get("details"))
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            == Some("fn::group_control_capability"))
        || (v.get("kind").and_then(Value::as_str) == Some("Internal")
            && v.get("result").and_then(Value::as_str).is_some_and(|v| {
                v.starts_with("Function 'fn::group_control_capability' not found:")
            }))
}
fn failure(v: &Value) -> Error {
    if v.get("kind").and_then(Value::as_str) == Some("NotAllowed") {
        return Error::Denied;
    }
    let msg = v
        .get("message")
        .or_else(|| v.get("result"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let code = if msg.starts_with("group:") {
        Some(msg)
    } else if msg.contains("error occurred") {
        msg.rsplit_once("group:").map(|(_, tail)| tail)
    } else {
        None
    };
    match code {
        Some("group:unavailable" | "unavailable") => Error::RoomUnavailable,
        Some("group:denied" | "denied") => Error::Denied,
        Some("group:read_only" | "read_only") => Error::ReadOnly,
        Some("group:conflict" | "conflict") => Error::Conflict,
        Some("group:rate_limited" | "rate_limited") => Error::RateLimited,
        _ => Error::Unavailable,
    }
}
fn statement(value: &Value) -> Result<&Value> {
    value
        .as_array()
        .filter(|a| a.len() == 1)
        .and_then(|a| a.first())
        .ok_or(Error::Binding)
}
fn result(value: Value) -> Result<Value> {
    let v = statement(&value)?;
    if v.get("status").and_then(Value::as_str) != Some("OK") {
        return Err(failure(v));
    }
    v.get("result").cloned().ok_or(Error::Binding)
}
fn decode<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| Error::Binding)
}
fn capability_result(value: Value) -> Result<Capability> {
    let v = statement(&value)?;
    if v.get("status").and_then(Value::as_str) == Some("OK") {
        return if v.get("result").and_then(Value::as_str) == Some("group_control_v1") {
            Ok(Capability::Supported)
        } else {
            Err(Error::Binding)
        };
    }
    if missing_capability(v) {
        Ok(Capability::Unsupported)
    } else {
        Err(failure(v))
    }
}
/// Time anchor sampled from the sync response and the beginning of that request.
/// Do not extend any deadline using local wall time or a later poll response.
#[derive(Clone, Copy)]
pub struct Clock {
    started: Instant,
    server_unix: u64,
}
impl Clock {
    pub fn from_sync(started: Instant, response: &Sync) -> Self {
        Self {
            started,
            server_unix: response.server_unix,
        }
    }
    pub fn deadline(self, until: u64) -> Option<Instant> {
        self.started.checked_add(Duration::from_secs(
            until.checked_sub(self.server_unix)?.checked_sub(1)?,
        ))
    }
}
pub struct Connection {
    socket: DatabaseSocket,
    session: Arc<Session>,
    database: String,
    actor: String,
    request_id: u64,
    closed: bool,
    supported: bool,
}
impl Connection {
    pub async fn connect(
        client: &IdentityClient,
        session: Arc<Session>,
        config: &SurrealConfig,
        slug: &str,
    ) -> Result<Self> {
        let workspaces = client
            .list_workspaces_async(&session)
            .await
            .map_err(|_| Error::Unavailable)?;
        let ws = workspaces
            .workspaces
            .iter()
            .find(|w| w.slug == slug)
            .ok_or(Error::Denied)?;
        session
            .require_collaboration_scope(ws)
            .map_err(|_| Error::Denied)?;
        if session.access.as_deref() != Some("participant") {
            return Err(Error::Denied);
        }
        let socket = connect_authenticated(&session, config, ws)
            .await
            .map_err(|_| Error::Unavailable)?;
        let mut c = Self {
            socket,
            session,
            database: ws.db_name.clone(),
            actor: String::new(),
            request_id: 2,
            closed: false,
            supported: false,
        };
        let response = result(c.query(IDENTITY, json!({}), false).await?)?;
        let row = response
            .as_array()
            .filter(|v| v.len() == 1)
            .and_then(|v| v.first())
            .ok_or(Error::Binding)?;
        if row.get("subject").and_then(Value::as_str) != Some(c.session.subject()) {
            return Err(Error::Binding);
        }
        c.actor = member_key(
            row.get("id")
                .and_then(Value::as_str)
                .ok_or(Error::Binding)?,
        )
        .ok_or(Error::Binding)?
        .to_owned();
        Ok(c)
    }
    pub fn actor(&self) -> &str {
        &self.actor
    }
    pub fn database(&self) -> &str {
        &self.database
    }
    pub fn ensure_current(&self) -> Result<()> {
        if self.closed
            || self.session.database() != Some(self.database.as_str())
            || self.session.ensure_current().is_err()
        {
            return Err(Error::Closed);
        }
        Ok(())
    }
    async fn query(&mut self, sql: &'static str, params: Value, mutation: bool) -> Result<Value> {
        self.ensure_current()?;
        self.request_id = self.request_id.checked_add(1).ok_or(Error::Closed)?;
        let response = timeout(
            Duration::from_secs(15),
            rpc_outcome(
                &mut self.socket,
                self.request_id,
                "query",
                json!([sql, params]),
            ),
        )
        .await;
        self.ensure_current()?;
        match response {
            Ok(Ok(Ok(v))) => Ok(v),
            Ok(Ok(Err(v))) => Err(failure(&v)),
            Ok(Err(IdentityError::Database)) | Ok(Err(IdentityError::Network)) | Err(_) => {
                self.closed = true;
                Err(if mutation {
                    Error::Uncertain
                } else {
                    Error::Closed
                })
            }
            _ => {
                self.closed = true;
                Err(Error::Binding)
            }
        }
    }
    pub async fn capability(&mut self) -> Result<Capability> {
        self.supported = false;
        let value = capability_result(self.query(CAPABILITY, json!({}), false).await?)?;
        self.supported = value == Capability::Supported;
        Ok(value)
    }
    async fn call<T: serde::de::DeserializeOwned>(
        &mut self,
        op: &'static str,
        input: Value,
        mutation: bool,
    ) -> Result<T> {
        if !self.supported {
            return Err(Error::Unavailable);
        }
        decode(result(
            self.query(CALL, json!({"op":op,"input":input}), mutation)
                .await?,
        )?)
    }
    pub async fn sync(
        &mut self,
        members: &[String],
        rooms: &[(&str, &Proof)],
    ) -> Result<(Sync, Clock)> {
        if members.len() > 100
            || rooms.len() > 8
            || !unique(members.iter().map(String::as_str))
            || members.iter().any(|m| !valid_key(m))
            || !unique(rooms.iter().map(|r| r.0))
            || rooms.iter().any(|r| !valid_id(r.0))
        {
            return Err(Error::Binding);
        }
        let groups = rooms
            .iter()
            .map(|r| json!({"room":r.0,"proof":r.1.expose()}))
            .collect::<Vec<_>>();
        let started = Instant::now();
        let mut value: Sync = self
            .call("sync", json!({"members":members,"groups":groups}), true)
            .await?;
        validate_sync(&mut value, self.database(), self.actor(), members, rooms)?;
        let clock = Clock::from_sync(started, &value);
        Ok((value, clock))
    }
    pub async fn create(
        &mut self,
        name: &str,
        members: &[String],
        nonce: &str,
        proof: &Proof,
    ) -> Result<View> {
        if name.trim() != name
            || !(1..=80).contains(&name.chars().count())
            || !(2..=7).contains(&members.len())
            || !unique(members.iter().map(String::as_str))
            || members.iter().any(|m| !valid_key(m) || m == self.actor())
            || !valid_id(nonce)
        {
            return Err(Error::Binding);
        }
        let v: View = self
            .call(
                "create",
                json!({"name":name,"members":members,"nonce":nonce,"proof":proof.expose()}),
                true,
            )
            .await?;
        v.validate(self.actor())?;
        if v.group.creator != self.actor()
            || v.group.name != name
            || v.group.roster.len() != members.len() + 1
            || !members.iter().all(|m| v.group.roster.contains(m))
        {
            return Err(Error::Binding);
        }
        Ok(v)
    }
    pub async fn join(
        &mut self,
        group: &Group,
        proof: &Proof,
        previous_epoch: &str,
    ) -> Result<View> {
        group.validate(self.actor())?;
        if !previous_epoch.is_empty() && !valid_id(previous_epoch) {
            return Err(Error::Binding);
        }
        let v: View = self
            .call(
                "join",
                json!({"room":group.id,"proof":proof.expose(),"previous_epoch":previous_epoch}),
                true,
            )
            .await?;
        v.validate(self.actor())?;
        if v.group != *group
            || (!previous_epoch.is_empty()
                && v.seat(self.actor())
                    .is_some_and(|s| s.epoch == previous_epoch))
        {
            return Err(Error::Binding);
        }
        Ok(v)
    }
    async fn status(
        &mut self,
        op: &'static str,
        room: &str,
        proof: &Proof,
        expected: &str,
    ) -> Result<()> {
        if !valid_id(room) {
            return Err(Error::Binding);
        }
        let v: Value = self
            .call(op, json!({"room":room,"proof":proof.expose()}), true)
            .await?;
        if v != json!({"status":expected}) {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub async fn reject(&mut self, room: &str, proof: &Proof) -> Result<()> {
        self.status("reject", room, proof, "rejected").await
    }
    pub async fn leave(&mut self, room: &str, proof: &Proof) -> Result<()> {
        self.status("leave", room, proof, "left").await
    }
    pub async fn revoke(&mut self, room: &str, proof: &Proof, recipient: &str) -> Result<View> {
        if !valid_id(room) || !valid_key(recipient) || recipient == self.actor() {
            return Err(Error::Binding);
        }
        let v: View = self
            .call(
                "revoke",
                json!({"room":room,"proof":proof.expose(),"recipient":recipient}),
                true,
            )
            .await?;
        v.validate(self.actor())?;
        if v.group.id != room
            || v.group.creator != self.actor()
            || !v.outgoing.as_ref().is_some_and(|rows| {
                rows.iter()
                    .any(|r| r.member == recipient && r.state == State::Revoked)
            })
        {
            return Err(Error::Binding);
        }
        Ok(v)
    }
    pub async fn poll(&mut self, room: &str, proof: &Proof) -> Result<Poll> {
        if !valid_id(room) {
            return Err(Error::Binding);
        }
        let v: Poll = self
            .call("poll", json!({"room":room,"proof":proof.expose()}), false)
            .await?;
        v.group.validate(self.actor())?;
        if v.group.group.id != room
            || v.signals.len() > 7
            || !unique(v.signals.iter().map(|s| s.wire_id.as_str()))
        {
            return Err(Error::Binding);
        }
        for s in &v.signals {
            validate_signal(s, &v.group, self.actor())?;
        }
        Ok(v)
    }
    pub async fn post(&mut self, room: &str, proof: &Proof, post: Post<'_>) -> Result<()> {
        let Post {
            peer_epoch,
            attempt,
            nonce,
            route,
            sdp,
            offer_hash,
        } = post;
        if !valid_id(room) || !valid_id(peer_epoch) || attempt == 0 || !valid_id(nonce) {
            return Err(Error::Binding);
        }
        let (op, kind) = if offer_hash.is_some() {
            ("answer", "answer")
        } else {
            ("offer", "offer")
        };
        let hash = data_sdp_hash(sdp, kind)?;
        let mut input = json!({"room":room,"proof":proof.expose(),"peer_epoch":peer_epoch,"attempt":attempt,"nonce":nonce,"sdp":sdp,"hash":hash});
        match (route, offer_hash) {
            (Some(r), None) => input["route"] = json!(r),
            (None, Some(h)) if valid_id(h) => input["offer_hash"] = json!(h),
            _ => return Err(Error::Binding),
        }
        let v: Value = self.call(op, input, true).await?;
        if v != json!({"status":"posted","attempt":attempt}) {
            return Err(Error::Binding);
        }
        Ok(())
    }
}
pub struct Post<'a> {
    pub peer_epoch: &'a str,
    pub attempt: u32,
    pub nonce: &'a str,
    pub route: Option<Route>,
    pub sdp: &'a str,
    pub offer_hash: Option<&'a str>,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rounded_remote_expiry_does_not_authorize_or_invalidate_other_seats() {
        let id = "f".repeat(64);
        let proof = Proof::new().unwrap();
        let rooms = [(id.as_str(), &proof)];
        let fixture = |own: u64, other: u64| {
            serde_json::from_value::<Sync>(json!({
            "workspace":"ws","server_unix":100,"presence":[],
            "invites":[{"group":{"id":"e".repeat(64),"name":"invite","creator":"a","roster":["a","b","c"]},"expires_unix":100}],
            "groups":[{"group":{"id":id,"name":"room","creator":"a","roster":["a","b","c"]},
            "own_state":"accepted","revision":1,"joined":[
              {"member":"a","epoch":"a".repeat(64),"lease_expires_unix":140},
              {"member":"b","epoch":"b".repeat(64),"lease_expires_unix":own},
              {"member":"c","epoch":"c".repeat(64),"lease_expires_unix":other}]}]
        })).unwrap()
        };
        let mut snapshot = fixture(145, 100);
        validate_sync(&mut snapshot, "ws", "b", &[], &rooms).unwrap();
        assert!(snapshot.invites.is_empty());
        let GroupStatus::View(view) = &snapshot.groups[0] else {
            panic!()
        };
        assert!(view.seat("a").is_some() && view.seat("b").is_some() && view.seat("c").is_none());
        for (own, other) in [(100, 140), (145, 99), (145, 161)] {
            assert_eq!(
                validate_sync(&mut fixture(own, other), "ws", "b", &[], &rooms),
                Err(Error::Binding)
            );
        }
    }
    #[test]
    fn only_exact_missing_function_is_legacy() {
        let exact = json!([{"status":"ERR","kind":"NotFound","details":{"kind":"Function","details":{"name":"fn::group_control_capability"}}}]);
        assert_eq!(capability_result(exact), Ok(Capability::Unsupported));
        for reply in [
            json!([{"status":"ERR","kind":"NotFound","details":{"kind":"Function","details":{"name":"fn::other"}}}]),
            json!([{"status":"ERR","result":"group:read_only"}]),
            json!([{"status":"ERR","kind":"NotAllowed"}]),
            json!([{"status":"OK","result":"group_control_v2"}]),
            json!([{"status":"OK","result":null}]),
        ] {
            assert!(capability_result(reply).is_err());
        }
        assert_eq!(
            capability_result(json!([{"status":"OK","result":"group_control_v1"}])),
            Ok(Capability::Supported)
        );
    }
    #[test]
    fn member_conversions_are_narrow_and_canonical() {
        assert_eq!(member_key("user:a1_2"), Some("a1_2"));
        assert_eq!(member_key("user:⟨123⟩"), Some("123"));
        assert_eq!(member_key("user:`123`"), Some("123"));
        for invalid in [
            "user:",
            "employee:a",
            "user:a-b",
            "user:a:b",
            "user: a",
            "user:⟨a`",
        ] {
            assert_eq!(member_key(invalid), None);
        }
    }
    #[test]
    fn server_anchor_is_conservative() {
        let started = Instant::now();
        let c = Clock {
            started,
            server_unix: 100,
        };
        assert_eq!(c.deadline(160).unwrap() - started, Duration::from_secs(59));
        assert!(c.deadline(99).is_none());
        assert_eq!(c.deadline(100), None);
    }

    #[tokio::test]
    async fn real_local_socket_uncertain_result_requires_fresh_capability() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for disconnect in [true, false] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_async(stream).await.unwrap();
                let raw = socket.next().await.unwrap().unwrap().into_text().unwrap();
                let request: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(request["params"][0], CAPABILITY);
                socket.send(Message::Text(json!({"id":request["id"],"result":[{"status":"OK","result":"group_control_v1"}]}).to_string().into())).await.unwrap();
                let raw = socket.next().await.unwrap().unwrap().into_text().unwrap();
                let request: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(request["params"][0], CALL);
                assert_eq!(request["params"][1]["op"], "sync");
                if disconnect {
                    socket.close(None).await.unwrap();
                } else {
                    socket.send(Message::Text(json!({"id":request["id"],"result":[{"status":"OK","result":{"workspace":"ws_fixture","presence":[{"member":"a","online":true}],"invites":[],"groups":[],"server_unix":100}}]}).to_string().into())).await.unwrap();
                }
            }
        });
        // This test only exercises the already-established local RPC transport,
        // not authentication. The real participant ACCESS fixture separately
        // runs real_group_control_client_contract on the pinned company fork.
        let now = crate::auth::unix_now().unwrap();
        let session = Arc::new(Session {
            origin: crate::IdentityConfig::new(
                "https://id.example.test/t/ck",
                "https://app.example.test",
                "fixture-client",
                "https://auth.example.test",
                "http://127.0.0.1:43123/auth/callback",
            )
            .unwrap(),
            access_token: Zeroizing::new(String::new()),
            subject: "local-fixture".into(),
            expires_at: now + 120,
            token_expires_at: now + 120,
            database: Some("ws_fixture".into()),
            access: Some("participant".into()),
            roles: Vec::new(),
            jwks_uri: url::Url::parse("https://id.example.test/t/ck/jwks.json").unwrap(),
        });
        let new_connection = |socket, session| Connection {
            socket,
            session,
            database: "ws_fixture".into(),
            actor: "a".into(),
            request_id: 2,
            closed: false,
            supported: false,
        };
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut first = new_connection(socket, session.clone());
        assert_eq!(first.capability().await.unwrap(), Capability::Supported);
        let members = vec!["a".into()];
        assert!(matches!(
            first.sync(&members, &[]).await,
            Err(Error::Uncertain)
        ));
        assert_eq!(first.ensure_current(), Err(Error::Closed));
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut next = new_connection(socket, session);
        // Stale support state cannot authorize requests on a different socket.
        assert!(matches!(
            next.sync(&members, &[]).await,
            Err(Error::Unavailable)
        ));
        assert_eq!(next.capability().await.unwrap(), Capability::Supported);
        let (sync, _) = next.sync(&members, &[]).await.unwrap();
        assert!(sync.presence[0].online);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn actual_local_socket_lost_create_receipt_reuses_exact_original_request() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let served = tokio::spawn(async move {
            // Simulated commit witness: first create is recorded, but its
            // actual local socket closes before a response. A second exact
            // nonce/proof request returns that same room instead of creating.
            let mut committed: Option<Value> = None;
            let mut creations = 0;
            let mut invitations = 0;
            for drop_receipt in [true, false] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_async(stream).await.unwrap();
                let probe: Value = serde_json::from_str(
                    &socket.next().await.unwrap().unwrap().into_text().unwrap(),
                )
                .unwrap();
                assert_eq!(probe["params"][0], CAPABILITY);
                socket.send(Message::Text(json!({"id":probe["id"],"result":[{"status":"OK","result":"group_control_v1"}]}).to_string().into())).await.unwrap();
                let request: Value = serde_json::from_str(
                    &socket.next().await.unwrap().unwrap().into_text().unwrap(),
                )
                .unwrap();
                assert_eq!(request["params"][0], CALL);
                assert_eq!(request["params"][1]["op"], "create");
                let input = request["params"][1]["input"].clone();
                assert_eq!(input["name"], "Local receipt fixture");
                assert_eq!(input["members"], json!(["b", "c"]));
                if drop_receipt {
                    assert!(committed.is_none());
                    committed = Some(input);
                    creations += 1;
                    invitations += 2;
                    socket.close(None).await.unwrap();
                } else {
                    // Compare the exact raw parameters including original random
                    // nonce and continuity proof without ever logging either.
                    assert!(committed.as_ref().is_some_and(|old| old == &input));
                    let view = json!({"group":{"id":"f".repeat(64),"name":"Local receipt fixture","creator":"a","roster":["a","b","c"]},
                        "revision":1,"joined":[{"member":"a","epoch":"a".repeat(64),"lease_expires_unix":160}],"own_state":"accepted",
                        "outgoing":[{"member":"b","state":"pending"},{"member":"c","state":"pending"}]});
                    socket
                        .send(Message::Text(
                            json!({"id":request["id"],"result":[{"status":"OK","result":view}]})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
            }
            (creations, invitations)
        });
        let now = crate::auth::unix_now().unwrap();
        let session = Arc::new(Session {
            origin: crate::IdentityConfig::new(
                "https://id.example.test/t/ck",
                "https://app.example.test",
                "fixture-client",
                "https://auth.example.test",
                "http://127.0.0.1:43123/auth/callback",
            )
            .unwrap(),
            access_token: Zeroizing::new(String::new()),
            subject: "local-fixture".into(),
            expires_at: now + 120,
            token_expires_at: now + 120,
            database: Some("ws_fixture".into()),
            access: Some("participant".into()),
            roles: Vec::new(),
            jwks_uri: url::Url::parse("https://id.example.test/t/ck/jwks.json").unwrap(),
        });
        let make = |socket, session| Connection {
            socket,
            session,
            database: "ws_fixture".into(),
            actor: "a".into(),
            request_id: 2,
            closed: false,
            supported: false,
        };
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut first = make(socket, session.clone());
        assert_eq!(first.capability().await.unwrap(), Capability::Supported);
        let nonce = random_id().unwrap();
        let proof = Proof::new().unwrap();
        let members = vec!["b".into(), "c".into()];
        assert!(matches!(
            first
                .create("Local receipt fixture", &members, &nonce, &proof)
                .await,
            Err(Error::Uncertain)
        ));
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut next = make(socket, session);
        assert_eq!(next.capability().await.unwrap(), Capability::Supported);
        let room = next
            .create("Local receipt fixture", &members, &nonce, &proof)
            .await
            .unwrap();
        assert_eq!(room.group.id, "f".repeat(64));
        assert_eq!(served.await.unwrap(), (1, 2));
    }

    #[tokio::test]
    async fn actual_local_probe_denial_and_timeout_never_mean_legacy() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let request: Value =
                serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            assert_eq!(request["params"][0], CAPABILITY);
            socket.send(Message::Text(json!({"id":request["id"],"error":{"code":-32002,"kind":"NotAllowed","message":"local fixture denied"}}).to_string().into())).await.unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let request: Value =
                serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            assert_eq!(request["params"][0], CAPABILITY);
            // A genuine elapsed timeout on the existing fixed 15-second RPC
            // budget. No simulated success or schema-missing response.
            tokio::time::sleep(Duration::from_secs(16)).await;
        });
        let now = crate::auth::unix_now().unwrap();
        let session = Arc::new(Session {
            origin: crate::IdentityConfig::new(
                "https://id.example.test/t/ck",
                "https://app.example.test",
                "fixture-client",
                "https://auth.example.test",
                "http://127.0.0.1:43123/auth/callback",
            )
            .unwrap(),
            access_token: Zeroizing::new(String::new()),
            subject: "local-fixture".into(),
            expires_at: now + 120,
            token_expires_at: now + 120,
            database: Some("ws_fixture".into()),
            access: Some("participant".into()),
            roles: Vec::new(),
            jwks_uri: url::Url::parse("https://id.example.test/t/ck/jwks.json").unwrap(),
        });
        let make = |socket, session| Connection {
            socket,
            session,
            database: "ws_fixture".into(),
            actor: "a".into(),
            request_id: 2,
            closed: false,
            supported: false,
        };
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut denied = make(socket, session.clone());
        assert_eq!(denied.capability().await, Err(Error::Denied));
        assert!(!denied.supported);
        let (socket, _) = connect_async(format!("ws://{address}/rpc")).await.unwrap();
        let mut slow = make(socket, session);
        let started = Instant::now();
        assert_eq!(slow.capability().await, Err(Error::Closed));
        assert!(started.elapsed() >= Duration::from_secs(15));
        assert!(!slow.supported);
        assert_eq!(slow.ensure_current(), Err(Error::Closed));
        task.abort();
    }
}
