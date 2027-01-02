//! 会议集成层（会议网状设计包 F）。
//!
//! 把 `ui::meeting` 的 MeetingCommand/MeetingUpdate 接到真实链路：
//! MeetingConnection（record 会话 RPC）→ native-signaling `Meeting`（房态/边状态机）
//! → 每条边一个 native-transport `MeetingEdge`（独立 WebRTC）→ native-call `MeetingMedia`
//! （本机一次采集、逐边扇出、远端按槽渲染）。
//!
//! 线程边界与 identity_ui 的工作线程一致：actor 任务在后台 runtime 运行，
//! 状态更新经身份事件泵送回主线程应用；SDP 只在信令行上传输（与聊天同形态）。
use crate::identity_ui::Event;
use crate::ui::meeting::{
    self, Capability, Contact, DeviceState, EdgeStatus, Invitation, MeetingCommand, MeetingError,
    MeetingUpdate, MemberView, RoomSnapshot, RoomState, Source, SpeechNotice, UnavailableReason,
    VideoSlot, placeholder_video,
};
use async_channel::{Receiver, Sender};
use bytes::Bytes;
use nsh_core::{element::AnyElement, prelude::*};
use std::{
    collections::BTreeMap,
    rc::Rc,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use surreal_ck_native_call::{
    CaptureInput, CaptureStatus, Source as CallSource, VideoConfig,
    meeting::{
        DeviceGate, GateOwner, MeetingEvent, MeetingMedia, MeetingVideoSink, MemberSlot,
        RenderSlot, SpeechAuthority, SpeechLoss, SpeechPermit,
    },
};
use surreal_ck_native_identity::{
    IceServer, IceServers, IdentityClient, Session, SurrealConfig,
    meeting::{MeetingConnection, RoomStatus, Route, valid_v2_code},
};
use surreal_ck_native_signaling::meeting::{
    AuthenticatedMeetingAnswer, AuthenticatedMeetingOffer, Meeting,
};
use surreal_ck_native_video_view::{COMPONENT_NAME, FramePublisher, RgbaFrame, open_stream};
use surreal_ck_peer_transport::{
    Route as TransportRoute,
    meeting::{
        Attempt, EdgeKey as TransportEdgeKey, JoinId, MeetingEdge, ObservedRoute, RoomId,
        RouteKind, offer_hash,
    },
    webrtc::{
        api::setting_engine::SettingEngine,
        ice_transport::ice_connection_state::RTCIceConnectionState,
        peer_connection::{
            peer_connection_state::RTCPeerConnectionState,
            sdp::session_description::RTCSessionDescription,
        },
    },
};

const TICK: Duration = Duration::from_secs(3);
const ATTEMPT_TTL: Duration = Duration::from_secs(35);
const RENEW_AFTER: Duration = Duration::from_secs(8);
const EDGE_RETRY: Duration = Duration::from_secs(15);
const ICE_REFRESH_MARGIN: Duration = Duration::from_secs(60);
const INVITATIONS_AFTER: Duration = Duration::from_secs(9);
const ALL_CALL_SOURCES: [CallSource; 3] = [
    CallSource::Microphone,
    CallSource::Camera,
    CallSource::Screen,
];

fn call_source(source: Source) -> CallSource {
    match source {
        Source::Mic => CallSource::Microphone,
        Source::Camera => CallSource::Camera,
        Source::Screen => CallSource::Screen,
    }
}
fn ui_source(source: CallSource) -> Source {
    match source {
        CallSource::Microphone => Source::Mic,
        CallSource::Camera => Source::Camera,
        CallSource::Screen => Source::Screen,
    }
}

type VideoStreams = BTreeMap<(String, String, Source), FramePublisher>;

/// 远端视频帧槽：每个成员×源一条 FramePublisher，sink 只写 mailbox，不解码。
#[derive(Clone, Default)]
pub struct VideoHub {
    streams: Arc<Mutex<VideoStreams>>,
}
impl VideoHub {
    fn publisher(&self, member: &str, join: &str, source: Source) -> Option<FramePublisher> {
        let key = (member.to_owned(), join.to_owned(), source);
        let mut map = self.streams.lock().ok()?;
        if let Some(stream) = map.get(&key) {
            return Some(stream.clone());
        }
        let stream = open_stream().ok()?;
        map.insert(key, stream.clone());
        Some(stream)
    }
    fn sink(&self) -> MeetingVideoSink {
        let hub = self.clone();
        Arc::new(move |slot: &RenderSlot, w: u16, h: u16, data: Bytes| {
            let Some(stream) = hub.publisher(
                &slot.member_id,
                slot.join_id.as_str(),
                ui_source(slot.source),
            ) else {
                return Err("视频输出不可用".into());
            };
            let frame = RgbaFrame::packed(w.into(), h.into(), data).map_err(|e| e.to_string())?;
            stream.present(frame).map(|_| ()).map_err(|e| e.to_string())
        })
    }
    fn stream_id(&self, member: &str, join: &str, source: Source) -> Option<String> {
        self.publisher(member, join, source)
            .map(|stream| stream.id().to_owned())
    }
    pub fn video(&self) -> VideoSlot {
        let hub = self.clone();
        Rc::new(
            move |member: &str, join: &str, source: Source| -> AnyElement {
                match hub.stream_id(member, join, source) {
                    Some(id) => native(COMPONENT_NAME)
                        .prop("streamId", serde_json::Value::String(id))
                        .w(px(320.0))
                        .h(px(180.0))
                        .into_element(),
                    None => placeholder_video(member, join, source),
                }
            },
        )
    }
    fn close_all(&self) {
        if let Ok(mut map) = self.streams.lock() {
            for (_, stream) in std::mem::take(&mut *map) {
                stream.close();
            }
        }
    }
}

/// UI 持有的句柄；`Shared` 跨线程交给身份工作循环。
#[derive(Clone)]
pub struct Bridge {
    state: meeting::MeetingState,
    commands: Sender<QueuedCommand>,
    shared: Arc<Shared>,
    hub: VideoHub,
}
pub struct Shared {
    commands: Receiver<QueuedCommand>,
    speech: Mutex<SpeechAuthority>,
    hub: VideoHub,
    running: std::sync::atomic::AtomicBool,
    generation: Mutex<u64>,
    stop: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}
struct QueuedCommand {
    command: MeetingCommand,
    // Captured at the actual user's click, not at some later actor iteration.
    speech: Option<SpeechPermit>,
    entry_failure: Option<SpeechLoss>,
}

impl QueuedCommand {
    fn new(command: MeetingCommand, speech: &SpeechAuthority, seat: Option<(&str, &str)>) -> Self {
        let (permit, entry_failure) = if command == MeetingCommand::StartEntryMicrophone {
            match seat
                .ok_or(SpeechLoss::Unconfirmed)
                .and_then(|(room, join)| speech.take_entry_microphone(room, join))
            {
                Ok(permit) => (Some(permit), None),
                Err(reason) => (None, Some(reason)),
            }
        } else {
            let permit = matches!(
                &command,
                MeetingCommand::SetDevice {
                    source: Source::Mic,
                    on: true
                }
            )
            .then(|| seat.and_then(|(room, join)| speech.permit_for(room, join)))
            .flatten();
            (permit, None)
        };
        Self {
            command,
            speech: permit,
            entry_failure,
        }
    }

    fn privacy(command: MeetingCommand) -> Self {
        Self {
            command,
            speech: None,
            entry_failure: None,
        }
    }
}

#[cfg(test)]
impl std::fmt::Debug for QueuedCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Debug::fmt(&self.command, f)
    }
}
#[cfg(test)]
impl PartialEq<MeetingCommand> for QueuedCommand {
    fn eq(&self, other: &MeetingCommand) -> bool {
        &self.command == other
    }
}

impl Default for Bridge {
    fn default() -> Self {
        Self::new()
    }
}
impl Bridge {
    pub fn new() -> Self {
        let (commands, receiver) = async_channel::unbounded();
        let hub = VideoHub::default();
        Self {
            state: meeting::MeetingState::new(),
            commands,
            shared: Arc::new(Shared {
                commands: receiver,
                speech: Mutex::new(SpeechAuthority::default()),
                hub: hub.clone(),
                running: false.into(),
                generation: Mutex::new(0),
                stop: Mutex::new(None),
            }),
            hub,
        }
    }
    pub fn shared(&self) -> Arc<Shared> {
        self.shared.clone()
    }
    pub fn state(&self) -> meeting::MeetingState {
        self.state
    }
    /// 保留原隐私停止入口；actor 未运行时丢弃。
    pub fn sender(&self) -> impl Fn(MeetingCommand) + Clone + 'static {
        let commands = self.commands.clone();
        let shared = self.shared.clone();
        move |command| {
            if shared.running.load(std::sync::atomic::Ordering::SeqCst) {
                let _ = commands.send_blocking(QueuedCommand::privacy(command));
            }
        }
    }
    /// Formal presentation commands carry the UI's accepted actor generation.
    /// Hold the existing generation mutex through local preparation and the
    /// original unbounded command enqueue. A newly started actor must not
    /// receive a stale room intent while its new UI event is still queued.
    pub fn scoped_sender(
        &self,
        scope: Signal<Option<meeting::MeetingUiScope>>,
    ) -> impl Fn(MeetingCommand) -> bool + Clone + 'static {
        let state = self.state;
        let commands = self.commands.clone();
        let shared = self.shared.clone();
        move |command| {
            if matches!(
                &command,
                MeetingCommand::SetDevice { on: false, .. }
                    | MeetingCommand::StopShare
                    | MeetingCommand::DismissError
            ) {
                // Do not weaken the existing privacy-stop path or pretend
                // a local dismissal must receive an actor response.
                let dismiss = matches!(&command, MeetingCommand::DismissError);
                state.prepare(&command);
                let sent = shared.running.load(std::sync::atomic::Ordering::SeqCst)
                    && commands
                        .send_blocking(QueuedCommand::privacy(command))
                        .is_ok();
                return dismiss || sent;
            }
            let expected = scope.get_untracked().map(|scope| scope.actor_generation);
            let generation = match shared.generation.try_lock() {
                Ok(generation) => generation,
                Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
                // Do not suspend the UI or re-enter its own preparation lock.
                // An unconfirmed dispatch may be retried explicitly later.
                Err(std::sync::TryLockError::WouldBlock) => return false,
            };
            if expected != Some(*generation)
                || !shared.running.load(std::sync::atomic::Ordering::SeqCst)
            {
                return false;
            }
            let authority = shared.speech.lock().unwrap_or_else(|p| p.into_inner());
            if matches!(&command, MeetingCommand::Leave | MeetingCommand::End) {
                authority.revoke(SpeechLoss::Closed);
            }
            let visible_room = state.get().room;
            let visible_seat = visible_room.as_ref().and_then(|room| {
                room.local_join_id
                    .as_deref()
                    .map(|join| (room.room_id.as_str(), join))
            });
            let queued = QueuedCommand::new(command, &authority, visible_seat);
            // An already blocked prejoin choice must not claim the microphone
            // is starting. The actor reports the original loss (or uncertainty).
            if queued.entry_failure.is_none() {
                state.prepare(&queued.command);
            }
            let accepted = commands.send_blocking(queued).is_ok();
            drop(generation);
            accepted
        }
    }
    pub fn video(&self) -> VideoSlot {
        self.hub.video()
    }
    /// 仅由主线程事件泵调用；代际不符的迟到更新被丢弃。
    /// 返回原有代际检查是否接受，界面附属状态必须沿用这同一次准入。
    pub fn apply(&self, generation: u64, update: MeetingUpdate) -> bool {
        let current = *self
            .shared
            .generation
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if generation == current {
            self.state.apply(update);
            true
        } else {
            false
        }
    }
    #[cfg(test)]
    pub(crate) fn set_isolated_ui_test_generation(&self, generation: u64) {
        // No actor, network or device is started by this test-only seam.
        assert!(
            !self
                .shared
                .running
                .load(std::sync::atomic::Ordering::SeqCst)
        );
        *self
            .shared
            .generation
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = generation;
    }
}

/// identity 工作循环入口：目录 Ready 后调用；调用方保证 session 是 participant 会话。
#[allow(clippy::too_many_arguments)]
pub fn start(
    shared: &Arc<Shared>,
    epoch: u64,
    generation: u64,
    client: IdentityClient,
    session: Arc<Session>,
    config: SurrealConfig,
    slug: String,
    contacts: Vec<Contact>,
    out: Sender<(u64, Event)>,
) {
    let speech = SpeechAuthority::default();
    {
        let mut current = shared.generation.lock().unwrap_or_else(|p| p.into_inner());
        let mut prior = shared.speech.lock().unwrap_or_else(|p| p.into_inner());
        prior.close();
        *prior = speech.clone();
        *current = generation;
        while shared.commands.try_recv().is_ok() {}
    }
    shared
        .running
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let (stop, stop_rx) = tokio::sync::oneshot::channel();
    *shared.stop.lock().unwrap_or_else(|p| p.into_inner()) = Some(stop);
    let shared = shared.clone();
    tokio::spawn(async move {
        run(
            epoch,
            generation,
            client,
            session,
            config,
            slug,
            contacts,
            shared.commands.clone(),
            stop_rx,
            out,
            shared.hub.clone(),
            speech,
        )
        .await;
        let current = shared.generation.lock().unwrap_or_else(|p| p.into_inner());
        if *current == generation {
            shared
                .running
                .store(false, std::sync::atomic::Ordering::SeqCst);
        }
    });
}
/// identity 清空/登出/切工作区时调用；actor 自行做媒体与边清理，这里补发能力降级。
pub fn stop(
    shared: &Arc<Shared>,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    reason: UnavailableReason,
) {
    shared
        .running
        .store(false, std::sync::atomic::Ordering::SeqCst);
    shared
        .speech
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .close();
    if let Some(stop) = shared.stop.lock().unwrap_or_else(|p| p.into_inner()).take() {
        let _ = stop.send(());
    }
    while shared.commands.try_recv().is_ok() {}
    shared.hub.close_all();
    let generation = *shared.generation.lock().unwrap_or_else(|p| p.into_inner());
    let _ = out.try_send((
        epoch,
        Event::Meeting(
            generation,
            MeetingUpdate::Capability(Capability::Unavailable { reason }),
        ),
    ));
}

struct EdgeWork {
    slot: MemberSlot,
    edge: MeetingEdge,
    offer_hash: Option<[u8; 32]>,
    deadline: Instant,
    status: EdgeStatus,
    route: Route,
    ice_failed: bool,
    media_attached: bool,
}

#[derive(Default)]
struct ManagedIce {
    config: Option<IceServers>,
    retry_after: Option<Instant>,
}

fn needs_ice_refresh(expires_at: Option<SystemTime>, now: SystemTime) -> bool {
    expires_at
        .and_then(|expiry| expiry.duration_since(now).ok())
        .is_none_or(|remaining| remaining <= ICE_REFRESH_MARGIN)
}

impl ManagedIce {
    async fn refresh(&mut self, client: &IdentityClient, session: &Session) -> Option<bool> {
        let usable = !needs_ice_refresh(
            self.config.as_ref().map(|ice| ice.expires_at),
            SystemTime::now(),
        ) && self
            .config
            .as_ref()
            .is_some_and(|ice| ice.is_fresh_for(ICE_REFRESH_MARGIN));
        if usable || self.retry_after.is_some_and(|retry| retry > Instant::now()) {
            return None;
        }
        self.config = client.meeting_ice_servers(session).await.ok();
        let unavailable = self.relay_server().is_none();
        self.retry_after = unavailable.then(|| Instant::now() + EDGE_RETRY);
        Some(unavailable)
    }

    fn stun_urls(&self) -> Vec<String> {
        self.config
            .iter()
            .flat_map(|ice| &ice.ice_servers)
            .filter(|server| server.username.is_none())
            .flat_map(|server| server.urls.iter().cloned())
            .collect()
    }

    fn relay_server(&self) -> Option<&IceServer> {
        let ice = self.config.as_ref()?;
        if !ice.is_fresh_for(ICE_REFRESH_MARGIN) {
            return None;
        }
        ice.ice_servers
            .iter()
            .find(|server| server.username.is_some())
    }

    fn transport(&self, route: Route) -> Option<(TransportRoute, Vec<String>)> {
        match route {
            Route::Direct => Some((TransportRoute::Direct, self.stun_urls())),
            Route::Relay => {
                let server = self.relay_server()?;
                Some((
                    TransportRoute::RelayFallback {
                        urls: server.urls.clone(),
                        username: server.username.as_ref()?.as_str().to_owned(),
                        credential: server.credential.as_ref()?.as_str().to_owned(),
                    },
                    vec![],
                ))
            }
        }
    }
}

fn next_route(
    previous: Option<(Route, bool)>,
    manual: bool,
    relay_available: bool,
) -> Option<Route> {
    match previous {
        None => Some(Route::Direct),
        Some((Route::Direct, true)) if relay_available => Some(Route::Relay),
        Some((Route::Relay, _)) if manual && relay_available => Some(Route::Relay),
        Some(_) if manual => Some(Route::Direct),
        Some(_) => None,
    }
}

fn report_edge_path(route: ObservedRoute, pc: RTCPeerConnectionState) -> EdgeStatus {
    match route {
        ObservedRoute::Direct => EdgeStatus::Direct,
        ObservedRoute::Relay => EdgeStatus::Relay,
        ObservedRoute::Unknown if pc == RTCPeerConnectionState::Connected => EdgeStatus::Unknown,
        ObservedRoute::Unknown => EdgeStatus::Connecting,
    }
}

fn transport_attempt(
    room: &str,
    local_join: &str,
    peer_join: &str,
    attempt_no: u32,
    route: RouteKind,
) -> Result<Attempt, String> {
    Ok(Attempt {
        edge: TransportEdgeKey::new(
            RoomId::new(room).map_err(|e| e.to_string())?,
            JoinId::new(local_join).map_err(|e| e.to_string())?,
            JoinId::new(peer_join).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?,
        attempt_no,
        nonce: [0; 16],
        route,
        expires_at: Instant::now() + ATTEMPT_TTL,
    })
}
fn route_kind(route: Route) -> RouteKind {
    match route {
        Route::Direct => RouteKind::Direct,
        Route::Relay => RouteKind::Relay,
    }
}

fn map_error(error: impl std::fmt::Display) -> MeetingError {
    let message = error.to_string();
    if message.contains("已满") {
        MeetingError::Full
    } else if message.contains("不存在") || message.contains("未获邀请") {
        MeetingError::NotFoundOrNotInvited
    } else if message.contains("过期") || message.contains("失效") {
        MeetingError::Expired
    } else {
        MeetingError::Retryable { msg: message }
    }
}

mod speech_authority;
use speech_authority::{
    RequestStart, SeatConfirmation, SeatIdentity, confirm_speech_seat, seat_failure,
};

fn speech_notice(reason: SpeechLoss) -> Option<SpeechNotice> {
    match reason {
        SpeechLoss::Revoked => Some(SpeechNotice::Revoked),
        SpeechLoss::Expired => Some(SpeechNotice::Expired),
        SpeechLoss::Unconfirmed => Some(SpeechNotice::Unconfirmed),
        SpeechLoss::Closed => None,
    }
}

struct CloseSpeech(SpeechAuthority);
impl Drop for CloseSpeech {
    fn drop(&mut self) {
        self.0.close();
    }
}

#[allow(clippy::too_many_arguments)]
async fn run(
    epoch: u64,
    generation: u64,
    client: IdentityClient,
    session: Arc<Session>,
    config: SurrealConfig,
    slug: String,
    contacts: Vec<Contact>,
    commands: Receiver<QueuedCommand>,
    mut stop: tokio::sync::oneshot::Receiver<()>,
    out: Sender<(u64, Event)>,
    hub: VideoHub,
    speech: SpeechAuthority,
) {
    let _speech_cleanup = CloseSpeech(speech.clone());
    let mut speech_seat = None;
    let mut speech_room: Option<String> = None;
    let mut microphone_feedback_pending = false;
    macro_rules! emit {
        ($update:expr) => {
            if out
                .send((epoch, Event::Meeting(generation, $update)))
                .await
                .is_err()
            {
                return;
            }
        };
    }
    // 连续相同的错误按调用点去重：同一点位的同文错误 10 秒内只报一次，
    // 避免 tick 循环刷屏；不同点位（或文案变化）的错误各自可见。
    let mut last_errors: BTreeMap<u32, (String, Instant)> = BTreeMap::new();
    macro_rules! fail {
        ($error:expr) => {{
            let rendered = ($error).to_string();
            // 取证用：包括被去重吞掉的在内，错误全量打到 stderr（实例日志）。
            eprintln!("[meeting] error@{}: {rendered}", line!());
            let emit_now = match last_errors.get(&line!()) {
                Some((text, at)) => *text != rendered || at.elapsed() > Duration::from_secs(10),
                None => true,
            };
            if emit_now {
                last_errors.insert(line!(), (rendered, Instant::now()));
                emit!(MeetingUpdate::Error(map_error($error)))
            }
        }};
    }
    let rpc = match MeetingConnection::connect(&client, session.clone(), &config, &slug).await {
        Ok(rpc) => rpc,
        Err(error) => {
            emit!(MeetingUpdate::Capability(Capability::Unavailable {
                reason: UnavailableReason::SchemaNotMigrated,
            }));
            fail!(error);
            return;
        }
    };
    let local_member = rpc.member_id().to_owned();
    let mut meeting = match Meeting::new(rpc) {
        Ok(meeting) => meeting,
        Err(error) => {
            emit!(MeetingUpdate::Capability(Capability::Unavailable {
                reason: UnavailableReason::SchemaNotMigrated,
            }));
            fail!(error);
            return;
        }
    };
    let (mut media, mut media_events) = MeetingMedia::new_guarded(hub.sink(), speech.clone());
    let mut mic_loss = media.microphone_loss();
    let mut mic_capture = media.capture_state();
    let mut last_mic_loss = None;
    let mut last_mic_state = None;
    // 远端音画回放默认是关的（与 1:1 通话一致，需显式打开）。
    // 会议即进入收听/观看态：建边前打开，后挂的边按此旗标配置。
    if let Err(error) = media.set_remote_audio_enabled(true).await {
        eprintln!("[meeting] 远端音频回放启用失败: {error}");
    }
    if let Err(error) = media.set_remote_video_enabled(true).await {
        eprintln!("[meeting] 远端视频回放启用失败: {error}");
    }
    let gate = DeviceGate::default();
    let mut lease = None;
    let mut last_invitations = Instant::now();
    let mut edges: BTreeMap<String, EdgeWork> = BTreeMap::new();
    let mut ice = ManagedIce::default();
    macro_rules! refresh_ice {
        () => {
            if let Some(unavailable) = ice.refresh(&client, &session).await {
                emit!(MeetingUpdate::ManagedIceUnavailable(unavailable));
            }
        };
    }
    macro_rules! stop_speech {
        ($reason:expr) => {{
            let reason = $reason;
            speech.revoke(reason);
            speech_seat = None;
            microphone_feedback_pending = true;
            if let (Some(notice), Some(room_id)) = (speech_notice(reason), speech_room.clone()) {
                emit!(MeetingUpdate::SpeechBlocked {
                    reason: notice,
                    room_id
                });
            }
        }};
    }
    macro_rules! confirm_seat {
        ($requested:expr, $establishing:expr) => {{
            let identity = SeatIdentity {
                workspace: session.database().unwrap_or_default(),
                member: meeting.authenticated_member(),
                expires_unix: session.expires_at(),
            };
            let confirmed = confirm_speech_seat(
                &speech,
                &mut speech_seat,
                &identity,
                meeting.current_snapshot(),
                $requested,
                $establishing,
            );
            if confirmed.is_ok() {
                let scope = meeting
                    .current_snapshot()
                    .map(|snapshot| snapshot.room.id.clone());
                if speech_room != scope {
                    microphone_feedback_pending = false;
                    last_mic_loss = None;
                    last_mic_state = None;
                }
                speech_room = scope;
            }
            if let Ok(SeatConfirmation::Blocked(reason)) = confirmed {
                microphone_feedback_pending = true;
                if let (Some(notice), Some(room_id)) = (speech_notice(reason), speech_room.clone())
                {
                    emit!(MeetingUpdate::SpeechBlocked {
                        reason: notice,
                        room_id
                    });
                }
            }
            confirmed
        }};
    }
    // 建边失败后的重试冷却，避免每个 tick 重复创建 PC/套接字。
    let mut retry_after: BTreeMap<String, Instant> = BTreeMap::new();
    let mut tick = tokio::time::interval(TICK);
    let mut last_renew = Instant::now();
    emit!(MeetingUpdate::LocalMember(local_member.clone()));
    emit!(MeetingUpdate::Capability(Capability::Available));
    emit!(MeetingUpdate::Contacts(contacts.clone()));
    match meeting.invitations().await {
        Ok(invitations) => {
            emit!(MeetingUpdate::Invitations(
                invitations
                    .iter()
                    .map(|invitation| map_invitation(invitation, &contacts))
                    .collect(),
            ));
        }
        Err(error) => fail!(error),
    }

    loop {
        // The original video/media mailbox is intentionally lossy; publication
        // loss and the actual capture-close state must survive backpressure and
        // a blocked RPC. Never infer a closed device from a blocked sender.
        let feedback = mic_loss.borrow_and_update().clone();
        drop(mic_capture.borrow_and_update());
        if media.microphone_publication_live() {
            microphone_feedback_pending = false;
            last_mic_loss = None;
            last_mic_state = None;
        } else {
            if let Some(loss) = feedback
                && speech_room.as_deref() == Some(loss.room.as_str())
                && last_mic_loss.as_ref() != Some(&loss)
            {
                microphone_feedback_pending = true;
                if let Some(reason) = speech_notice(loss.reason) {
                    emit!(MeetingUpdate::SpeechBlocked {
                        reason,
                        room_id: loss.room.clone()
                    });
                }
                last_mic_loss = Some(loss);
                last_mic_state = None;
            }
            if microphone_feedback_pending {
                let state = microphone_device(&media);
                if last_mic_state != Some(state) {
                    emit!(MeetingUpdate::Device {
                        source: Source::Mic,
                        state
                    });
                    last_mic_state = Some(state);
                }
            }
        }
        tokio::select! {
            _ = &mut stop => break,
            _ = mic_loss.changed() => {},
            _ = mic_capture.changed() => {},
            command = commands.recv() => {
                let Ok(QueuedCommand { command, speech: click_permit, entry_failure }) = command else { break };
                let requested = RequestStart::now();
                match command {
                    MeetingCommand::CreateFor { member_id }
                        if member_id == local_member
                            || local_member.strip_prefix("user:") == Some(member_id.as_str()) =>
                    {
                        emit!(MeetingUpdate::Error(MeetingError::SelfInvite));
                    }
                    command @ (MeetingCommand::Create | MeetingCommand::CreateFor { .. }) => match meeting.create().await {
                        Ok(()) => {
                            if let Err(reason) = confirm_seat!(requested, true) {
                                stop_speech!(reason);
                                teardown(&mut media, &mut edges).await;
                                meeting.clear();
                                emit!(MeetingUpdate::Ended { by_host: false });
                                continue;
                            }
                            tick = tokio::time::interval(TICK);
                            eprintln!("[meeting] create ok");
                            emit_snapshot(&meeting, &edges, &contacts, &out, epoch, generation, &media).await;
                            if let MeetingCommand::CreateFor { member_id } = command
                                && let Err(error) = meeting.invite(&[member_id]).await
                            {
                                fail!(error);
                            }
                            ice = ManagedIce::default();
                            retry_after.clear();
                            refresh_ice!();
                        }
                        Err(error) => {
                            eprintln!("[meeting] create failed: {error}");
                            emit!(MeetingUpdate::Error(map_error(error)));
                        }
                    },
                    MeetingCommand::Invite { member_ids, .. } => {
                        match meeting.invite(&member_ids).await {
                            Ok(result) => eprintln!("[meeting] invite ok: {:?}", result.invited),
                            Err(error) => fail!(error),
                        }
                    }
                    MeetingCommand::Join { room_code } => match meeting.join(&room_code).await {
                        Ok(()) => {
                            if let Err(reason) = confirm_seat!(requested, true) {
                                stop_speech!(reason);
                                teardown(&mut media, &mut edges).await;
                                meeting.clear();
                                emit!(MeetingUpdate::Ended { by_host: false });
                                continue;
                            }
                            tick = tokio::time::interval(if valid_v2_code(&room_code) { Duration::from_secs(1) } else { TICK });
                            eprintln!("[meeting] join ok");
                            emit_snapshot(&meeting, &edges, &contacts, &out, epoch, generation, &media).await;
                            ice = ManagedIce::default();
                            retry_after.clear();
                            refresh_ice!();
                        }
                        Err(error) => {
                            eprintln!("[meeting] join failed: {error}");
                            emit!(MeetingUpdate::Error(map_error(error)));
                        }
                    },
                    command @ (MeetingCommand::SetDevice { .. } | MeetingCommand::StartEntryMicrophone) => {
                        let (source, on) = match command {
                            MeetingCommand::SetDevice { source, on } => (source, on),
                            _ => (Source::Mic, true),
                        };
                        if source == Source::Mic && on && !click_permit.as_ref().is_some_and(|p| speech.accepts(p)) {
                            if !media.microphone_publication_live() {
                                let notice = click_permit.as_ref().and_then(SpeechPermit::loss).or(entry_failure).and_then(speech_notice)
                                    .unwrap_or(SpeechNotice::Unconfirmed);
                                if let Some(room_id) = speech_room.clone() {
                                    emit!(MeetingUpdate::SpeechBlocked { reason: notice, room_id });
                                }
                                emit!(MeetingUpdate::Device { source: Source::Mic, state: microphone_device(&media) });
                            }
                            continue;
                        }
                        set_device(&mut media, &gate, &mut lease, source, on, click_permit, &out, epoch, generation).await;
                    }
                    MeetingCommand::StartShare => {
                        set_device(&mut media, &gate, &mut lease, Source::Screen, true, None, &out, epoch, generation).await;
                    }
                    MeetingCommand::StopShare => {
                        set_device(&mut media, &gate, &mut lease, Source::Screen, false, None, &out, epoch, generation).await;
                    }
                    MeetingCommand::RetryEdge { join_id, .. } => {
                        let previous = edges.get(&join_id).map(|work| (work.route, work.ice_failed));
                        if let Some(work) = edges.remove(&join_id) {
                            let _ = media.detach_edge(&work.slot).await;
                            let _ = work.edge.close().await;
                        }
                        retry_after.remove(&join_id);
                        let _ = meeting.fail_edge(&join_id);
                        if meeting.local_join().is_some_and(|local| local < join_id.as_str()) {
                            refresh_ice!();
                            let route = next_route(previous, true, ice.relay_server().is_some()).unwrap_or(Route::Direct);
                            offer_peer(&mut meeting, &mut media, &mut edges, &mut retry_after, &join_id, route, &ice, &out, epoch, generation).await;
                        }
                    }
                    MeetingCommand::Leave => {
                        stop_speech!(SpeechLoss::Closed);
                        teardown(&mut media, &mut edges).await;
                        match meeting.leave().await {
                            Ok(()) => eprintln!("[meeting] leave ok"),
                            Err(error) => fail!(error),
                        }
                        emit!(MeetingUpdate::Left);
                    }
                    MeetingCommand::End => {
                        stop_speech!(SpeechLoss::Closed);
                        teardown(&mut media, &mut edges).await;
                        match meeting.end().await {
                            Ok(()) => eprintln!("[meeting] end ok"),
                            Err(error) => fail!(error),
                        }
                        emit!(MeetingUpdate::Ended { by_host: true });
                    }
                    MeetingCommand::DismissError => {}
                }
            }
            event = media_events.recv() => {
                let Some(event) = event else { break };
                match event {
                    MeetingEvent::EdgeFailed { slot, message } => {
                        if let Some(work) = edges.get_mut(slot.join_id.as_str())
                            && work.media_attached
                        {
                            work.status = EdgeStatus::Failed { retryable: true };
                            let _ = meeting.fail_edge(slot.join_id.as_str());
                            fail!(message);
                        }
                    }
                    MeetingEvent::Failed { source, message } => {
                        if let Some(source) = source {
                            let state = if source == CallSource::Microphone { microphone_device(&media) } else { DeviceState::Off };
                            emit!(MeetingUpdate::Device { source: ui_source(source), state });
                        }
                        fail!(message);
                    }
                    MeetingEvent::CaptureStarted(source) => {
                        if source != CallSource::Microphone || media.microphone_publication_live() {
                            emit!(MeetingUpdate::Device { source: ui_source(source), state: DeviceState::On });
                        }
                    }
                    MeetingEvent::CaptureStopped(source) => {
                        if source != CallSource::Microphone || !media.microphone_publication_live() {
                            let state = if source == CallSource::Microphone { microphone_device(&media) } else { DeviceState::Off };
                            emit!(MeetingUpdate::Device { source: ui_source(source), state });
                        }
                    }
                    MeetingEvent::SpeechBlocked(_) => { /* reliable scoped watch above */ }
                    _ => {}
                }
            }
            _ = tick.tick() => {
                // 邀请收件箱与是否在会无关：每 9 秒轮询一次，新邀请才会出现在 UI。
                if last_invitations.elapsed() >= INVITATIONS_AFTER {
                    last_invitations = Instant::now();
                    match meeting.invitations().await {
                        Ok(invitations) => {
                            emit!(MeetingUpdate::Invitations(
                                invitations
                                    .iter()
                                    .map(|invitation| map_invitation(invitation, &contacts))
                                    .collect(),
                            ));
                        }
                        Err(error) => fail!(error),
                    }
                }
                if meeting.local_join().is_none() {
                    continue;
                }
                if last_renew.elapsed() >= RENEW_AFTER {
                    let requested = RequestStart::now();
                    last_renew = requested.monotonic;
                    match meeting.renew().await {
                        Ok(removed) => {
                            if let Err(reason) = confirm_seat!(requested, false) {
                                stop_speech!(reason);
                                teardown(&mut media, &mut edges).await;
                                meeting.clear();
                                emit!(MeetingUpdate::Ended { by_host: false });
                                continue;
                            }
                            drop_edges(&mut media, &mut edges, removed, meeting.local_join().unwrap_or_default()).await;
                        }
                        Err(error) => {
                            // 明确席位/身份失效优先切断本机发送；短网络错误不延长或撤掉原租约。
                            if let Some(reason) = seat_failure(&error) {
                                stop_speech!(reason);
                                teardown(&mut media, &mut edges).await;
                                meeting.clear();
                                emit!(MeetingUpdate::Ended { by_host: false });
                                continue;
                            }
                            fail!(error);
                        }
                    }
                }
                let requested = RequestStart::now();
                match meeting.snapshot().await {
                    Ok(removed) => {
                        if let Err(reason) = confirm_seat!(requested, false) {
                            stop_speech!(reason);
                            teardown(&mut media, &mut edges).await;
                            meeting.clear();
                            emit!(MeetingUpdate::Ended { by_host: false });
                            continue;
                        }
                        drop_edges(&mut media, &mut edges, removed, meeting.local_join().unwrap_or_default()).await;
                    }
                    Err(error) => {
                        if let Some(reason) = seat_failure(&error) {
                            stop_speech!(reason);
                            teardown(&mut media, &mut edges).await;
                            meeting.clear();
                            emit!(MeetingUpdate::Ended { by_host: false });
                            continue;
                        }
                        fail!(error);
                    }
                }
                if matches!(meeting.current_snapshot().map(|s| s.room.status), Some(RoomStatus::Ended)) {
                    stop_speech!(SpeechLoss::Revoked);
                    teardown(&mut media, &mut edges).await;
                    meeting.clear();
                    emit!(MeetingUpdate::Ended { by_host: false });
                    continue;
                }
                match meeting.poll_offers().await {
                    Ok(offers) => {
                        for offer in offers {
                            if offer.route() == Route::Relay {
                                refresh_ice!();
                            }
                            answer_offer(&mut meeting, &mut media, &mut edges, offer, &ice, &out, epoch, generation).await;
                        }
                    }
                    Err(error) => fail!(error),
                }
                match meeting.poll_answers().await {
                    Ok(answers) => {
                        for answer in answers {
                            accept_answer(&mut edges, answer, &out, epoch, generation).await;
                        }
                    }
                    Err(error) => fail!(error),
                }
                for (peer_join, work) in edges.iter_mut() {
                    let ice_state = work.edge.ice_connection_state();
                    if work.status.can_retry() && ice_state != RTCIceConnectionState::Failed {
                        continue;
                    }
                    let pc_state = work.edge.connection_state();
                    if pc_state == RTCPeerConnectionState::Connected && !work.media_attached {
                        let attach = match work.edge.take_events() {
                            Some(events) => media.attach_edge(work.slot.clone(), work.edge.media(), events).await.map_err(|e| e.to_string()),
                            None => Err("边事件通道缺失".to_owned()),
                        };
                        if let Err(error) = attach {
                            work.status = EdgeStatus::Failed { retryable: true };
                            let _ = meeting.fail_edge(peer_join);
                            fail!(error);
                            continue;
                        }
                        work.media_attached = true;
                    }
                    let timed_out = work.deadline <= Instant::now()
                        && work.status == EdgeStatus::Connecting
                        && pc_state != RTCPeerConnectionState::Connected;
                    work.ice_failed = ice_state == RTCIceConnectionState::Failed
                        || (timed_out && work.offer_hash.is_none() && ice_state == RTCIceConnectionState::Checking);
                    work.status = if work.ice_failed || timed_out
                        || matches!(pc_state, RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed)
                    {
                        let _ = meeting.fail_edge(peer_join);
                        EdgeStatus::Failed { retryable: true }
                    } else {
                        report_edge_path(work.edge.stats().await.route, pc_state)
                    };
                }
                if meeting.local_join().is_some_and(|local| edges.iter().any(|(peer, work)| {
                    local < peer.as_str() && work.route == Route::Direct && work.ice_failed
                })) {
                    refresh_ice!();
                }
                ensure_edges(&mut meeting, &mut media, &mut edges, &mut retry_after, &ice, &out, epoch, generation).await;
                emit_snapshot(&meeting, &edges, &contacts, &out, epoch, generation, &media).await;
            }
        }
    }
    // 通道关闭或 stop：尽力清理本机资源；会话已结束时不发 RPC。
    speech.close();
    let _ = media.shutdown().await;
    for (_, work) in edges {
        let _ = work.edge.close().await;
    }
    hub.close_all();
}

#[allow(clippy::too_many_arguments)]
async fn set_device(
    media: &mut MeetingMedia,
    gate: &DeviceGate,
    lease: &mut Option<surreal_ck_native_call::meeting::DeviceLease>,
    source: Source,
    on: bool,
    permit: Option<SpeechPermit>,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
) {
    macro_rules! emit {
        ($update:expr) => {{
            let _ = out.send((epoch, Event::Meeting(generation, $update))).await;
        }};
    }
    if on {
        if lease.is_none() {
            match gate.try_acquire(GateOwner::Meeting) {
                Ok(acquired) => *lease = Some(acquired),
                Err(_) => {
                    emit!(MeetingUpdate::Device {
                        source,
                        state: DeviceState::Off
                    });
                    emit!(MeetingUpdate::Error(MeetingError::Retryable {
                        msg: "设备正被 1:1 通话占用".into()
                    }));
                    return;
                }
            }
        }
        match default_input(call_source(source)) {
            Some(input) => match media
                .start_capture_authorized(call_source(source), input, permit)
                .await
            {
                Ok(()) => emit!(MeetingUpdate::Device {
                    source,
                    state: if source == Source::Mic {
                        microphone_device(media)
                    } else {
                        DeviceState::On
                    }
                }),
                Err(error) => {
                    eprintln!("[meeting] device {source:?} start failed: {error}");
                    emit!(MeetingUpdate::Device {
                        source,
                        state: if source == Source::Mic {
                            microphone_device(media)
                        } else {
                            DeviceState::Off
                        }
                    });
                    emit!(MeetingUpdate::Error(map_error(error)));
                }
            },
            None => {
                emit!(MeetingUpdate::Device {
                    source,
                    state: DeviceState::Off
                });
                emit!(MeetingUpdate::Error(MeetingError::Unavailable(
                    UnavailableReason::UnsupportedPlatform
                )));
            }
        }
    } else {
        match media.stop_capture(call_source(source)).await {
            Ok(()) => emit!(MeetingUpdate::Device {
                source,
                state: DeviceState::Off
            }),
            Err(error) => {
                emit!(MeetingUpdate::Device {
                    source,
                    state: DeviceState::StopUnconfirmed
                });
                emit!(MeetingUpdate::Error(map_error(error)));
            }
        }
    }
}

fn map_invitation(
    invitation: &surreal_ck_native_identity::meeting::Invitation,
    contacts: &[Contact],
) -> Invitation {
    Invitation {
        room_code: invitation.code.clone(),
        host_name: contacts
            .iter()
            .find(|contact| contact.member_id == invitation.host)
            .map(|contact| contact.name.clone())
            .unwrap_or_else(|| invitation.host.clone()),
        invited_at: format!(
            "{} 秒后过期",
            invitation
                .expires_unix
                .saturating_sub(invitation.server_unix)
        ),
    }
}

#[allow(clippy::too_many_arguments)]
async fn emit_snapshot(
    meeting: &Meeting<MeetingConnection>,
    edges: &BTreeMap<String, EdgeWork>,
    contacts: &[Contact],
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
    media: &MeetingMedia,
) {
    let Some(snapshot) = meeting.current_snapshot() else {
        return;
    };
    let local = meeting.local_join();
    let local_capture = media.capture_state();
    let capture = local_capture.borrow().clone();
    let view = RoomSnapshot {
        room_id: snapshot.room.id.clone(),
        room_code: snapshot.room.code.clone(),
        version: snapshot.room.version,
        state: match snapshot.room.status {
            RoomStatus::Open => RoomState::Active,
            RoomStatus::Ended => RoomState::Ended,
        },
        host: snapshot.room.host.clone(),
        local_join_id: local.map(str::to_owned),
        members: snapshot
            .members
            .iter()
            .map(|member| {
                let is_local = local == Some(member.join_id.as_str());
                let (mic, camera, sharing) = if is_local {
                    (
                        microphone_device(media),
                        device_from_capture(capture.status(CallSource::Camera)),
                        matches!(capture.status(CallSource::Screen), CaptureStatus::Running),
                    )
                } else {
                    // 远端成员的设备态不在房间快照里（服务端不落字段），
                    // 从该边媒体的回放状态推导。
                    let remote = JoinId::new(member.join_id.as_str())
                        .ok()
                        .map(|join_id| MemberSlot {
                            member_id: member.member.clone(),
                            join_id,
                        })
                        .and_then(|slot| media.playback_state(&slot))
                        .map(|p| p.borrow().clone());
                    (
                        remote
                            .as_ref()
                            .map(|s| device_from_capture(s.status(CallSource::Microphone)))
                            .unwrap_or(DeviceState::Off),
                        remote
                            .as_ref()
                            .map(|s| device_from_capture(s.status(CallSource::Camera)))
                            .unwrap_or(DeviceState::Off),
                        remote
                            .as_ref()
                            .map(|s| matches!(s.status(CallSource::Screen), CaptureStatus::Running))
                            .unwrap_or(false),
                    )
                };
                MemberView {
                    member_id: member.member.clone(),
                    display_name: contacts
                        .iter()
                        .find(|contact| contact.member_id == member.member)
                        .map(|contact| contact.name.clone())
                        .unwrap_or_else(|| {
                            if member.member.starts_with("guest:") {
                                "访客".into()
                            } else if member.member.starts_with("member:") {
                                "工作区成员".into()
                            } else {
                                member.member.clone()
                            }
                        }),
                    join_id: member.join_id.clone(),
                    is_host: member.member == snapshot.room.host,
                    is_local,
                    mic,
                    camera,
                    sharing,
                    edge: edges
                        .get(&member.join_id)
                        .map(|work| work.status.clone())
                        .unwrap_or(if is_local {
                            EdgeStatus::Unknown
                        } else {
                            EdgeStatus::Connecting
                        }),
                }
            })
            .collect(),
    };
    let _ = out
        .send((
            epoch,
            Event::Meeting(generation, MeetingUpdate::Snapshot(view)),
        ))
        .await;
}
fn microphone_device(media: &MeetingMedia) -> DeviceState {
    let status = media
        .capture_state()
        .borrow()
        .status(CallSource::Microphone);
    match status {
        CaptureStatus::Running if !media.microphone_publication_live() => DeviceState::Stopping,
        status => device_from_capture(status),
    }
}

fn device_from_capture(status: CaptureStatus) -> DeviceState {
    match status {
        CaptureStatus::Running => DeviceState::On,
        CaptureStatus::Unconfirmed => DeviceState::StopUnconfirmed,
        _ => DeviceState::Off,
    }
}

/// 仅由 join_id 较小侧发起首轮直连及失败后的中继轮次。
#[allow(clippy::too_many_arguments)]
async fn ensure_edges(
    meeting: &mut Meeting<MeetingConnection>,
    media: &mut MeetingMedia,
    edges: &mut BTreeMap<String, EdgeWork>,
    retry_after: &mut BTreeMap<String, Instant>,
    ice: &ManagedIce,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
) {
    let (Some(snapshot), Some(local)) = (
        meeting.current_snapshot().cloned(),
        meeting.local_join().map(str::to_owned),
    ) else {
        return;
    };
    for join in snapshot.members.iter().map(|m| m.join_id.clone()) {
        if local >= join || retry_after.get(&join).is_some_and(|t| *t > Instant::now()) {
            continue;
        }
        let previous = edges.get(&join).map(|work| (work.route, work.ice_failed));
        if let Some(route) = next_route(previous, false, ice.relay_server().is_some()) {
            offer_peer(
                meeting,
                media,
                edges,
                retry_after,
                &join,
                route,
                ice,
                out,
                epoch,
                generation,
            )
            .await;
        }
    }
}
#[allow(clippy::too_many_arguments)]
async fn offer_peer(
    meeting: &mut Meeting<MeetingConnection>,
    media: &mut MeetingMedia,
    edges: &mut BTreeMap<String, EdgeWork>,
    retry_after: &mut BTreeMap<String, Instant>,
    peer_join: &str,
    route: Route,
    ice: &ManagedIce,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
) {
    let Some((transport, stun)) = ice.transport(route) else {
        return;
    };
    let prepared = async {
        let (snapshot, local) = (
            meeting.current_snapshot().cloned().ok_or("未在会议中")?,
            meeting
                .local_join()
                .map(str::to_owned)
                .ok_or("未在会议中")?,
        );
        let member = snapshot
            .members
            .iter()
            .find(|m| m.join_id == peer_join)
            .ok_or("成员已离开")?
            .member
            .clone();
        let number = meeting
            .next_edge_attempt(peer_join)
            .map_err(|e| e.to_string())?;
        let attempt = transport_attempt(
            &snapshot.room.id,
            &local,
            peer_join,
            number,
            route_kind(route),
        )?;
        Ok::<_, String>((attempt, local, member))
    }
    .await;
    let (attempt, local, member) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            retry_after.insert(peer_join.to_owned(), Instant::now() + EDGE_RETRY);
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
            return;
        }
    };
    let local_id = JoinId::new(&local).map_err(|e| e.to_string());
    let mut edge = match local_id {
        Ok(local_id) => {
            match MeetingEdge::new(attempt, local_id, transport, stun, SettingEngine::default())
                .await
            {
                Ok(edge) => edge,
                Err(error) => {
                    retry_after.insert(peer_join.to_owned(), Instant::now() + EDGE_RETRY);
                    let _ = out
                        .send((
                            epoch,
                            Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                        ))
                        .await;
                    return;
                }
            }
        }
        Err(error) => {
            retry_after.insert(peer_join.to_owned(), Instant::now() + EDGE_RETRY);
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
            return;
        }
    };
    // 建边后的每一步都可能失败：失败时必须 close 已建的 edge，
    // 否则 PC/UDP 套接字会随每个重试 tick 泄漏。
    let result = async {
        let offer = edge.offer().await.map_err(|e| e.to_string())?;
        let hash = offer_hash(&offer);
        let offer_json = serde_json::to_string(&offer).map_err(|e| e.to_string())?;
        meeting
            .start_edge(peer_join, route, &offer_json)
            .await
            .map_err(|e| e.to_string())?;
        let slot = MemberSlot {
            member_id: member,
            join_id: JoinId::new(peer_join).map_err(|e| e.to_string())?,
        };
        Ok::<_, String>((slot, hash))
    }
    .await;
    match result {
        Ok((slot, hash)) => {
            retry_after.remove(peer_join);
            if let Some(old) = edges.insert(
                peer_join.to_owned(),
                EdgeWork {
                    slot,
                    edge,
                    offer_hash: Some(hash),
                    deadline: Instant::now() + ATTEMPT_TTL,
                    status: EdgeStatus::Connecting,
                    route,
                    ice_failed: false,
                    media_attached: false,
                },
            ) {
                let _ = media.detach_edge(&old.slot).await;
                let _ = old.edge.close().await;
            }
        }
        Err(error) => {
            let _ = edge.close().await;
            let _ = meeting.fail_edge(peer_join);
            retry_after.insert(peer_join.to_owned(), Instant::now() + EDGE_RETRY);
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
        }
    }
}
#[allow(clippy::too_many_arguments)]
async fn answer_offer(
    meeting: &mut Meeting<MeetingConnection>,
    media: &mut MeetingMedia,
    edges: &mut BTreeMap<String, EdgeWork>,
    offer: AuthenticatedMeetingOffer,
    ice: &ManagedIce,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
) {
    let route = offer.route();
    let Some((transport, stun)) = ice.transport(route) else {
        return;
    };
    let prepared = async {
        let (snapshot, local) = (
            meeting.current_snapshot().cloned().ok_or("未在会议中")?,
            meeting
                .local_join()
                .map(str::to_owned)
                .ok_or("未在会议中")?,
        );
        let peer_join = offer.peer_join().to_owned();
        let attempt = transport_attempt(
            &snapshot.room.id,
            &local,
            &peer_join,
            offer.attempt(),
            route_kind(offer.route()),
        )?;
        Ok::<_, String>((attempt, local, peer_join))
    }
    .await;
    let (attempt, local, peer_join) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
            return;
        }
    };
    let local_id = JoinId::new(&local).map_err(|e| e.to_string());
    let mut edge = match local_id {
        Ok(local_id) => {
            match MeetingEdge::new(attempt, local_id, transport, stun, SettingEngine::default())
                .await
            {
                Ok(edge) => edge,
                Err(error) => {
                    let _ = out
                        .send((
                            epoch,
                            Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                        ))
                        .await;
                    return;
                }
            }
        }
        Err(error) => {
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
            return;
        }
    };
    // 与 offer_peer 同理：失败必须 close，避免套接字泄漏。
    let result = async {
        let desc: RTCSessionDescription =
            serde_json::from_str(offer.sdp_json()).map_err(|e| e.to_string())?;
        let answer = edge.answer(desc).await.map_err(|e| e.to_string())?;
        let answer_json = serde_json::to_string(&answer).map_err(|e| e.to_string())?;
        meeting
            .answer(&offer, &answer_json)
            .await
            .map_err(|e| e.to_string())?;
        let slot = MemberSlot {
            member_id: offer.peer_member().to_owned(),
            join_id: JoinId::new(&peer_join).map_err(|e| e.to_string())?,
        };
        Ok::<_, String>(slot)
    }
    .await;
    match result {
        Ok(slot) => {
            if let Some(old) = edges.insert(
                peer_join,
                EdgeWork {
                    slot,
                    edge,
                    offer_hash: None,
                    deadline: Instant::now() + ATTEMPT_TTL,
                    status: EdgeStatus::Connecting,
                    route,
                    ice_failed: false,
                    media_attached: false,
                },
            ) {
                let _ = media.detach_edge(&old.slot).await;
                let _ = old.edge.close().await;
            }
        }
        Err(error) => {
            let _ = edge.close().await;
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
        }
    }
}
async fn accept_answer(
    edges: &mut BTreeMap<String, EdgeWork>,
    answer: AuthenticatedMeetingAnswer,
    out: &Sender<(u64, Event)>,
    epoch: u64,
    generation: u64,
) {
    let peer = answer.peer_join().to_owned();
    let Some(work) = edges.get_mut(&peer) else {
        return;
    };
    let Some(hash) = work.offer_hash else {
        return;
    };
    let result = async {
        let desc: RTCSessionDescription =
            serde_json::from_str(answer.sdp_json()).map_err(|e| e.to_string())?;
        work.edge
            .accept_answer(desc, hash)
            .await
            .map_err(|e| e.to_string())
    }
    .await;
    match result {
        Ok(()) => work.offer_hash = None,
        Err(error) => {
            work.status = EdgeStatus::Failed { retryable: true };
            let _ = out
                .send((
                    epoch,
                    Event::Meeting(generation, MeetingUpdate::Error(map_error(error))),
                ))
                .await;
        }
    }
}
async fn drop_edges(
    media: &mut MeetingMedia,
    edges: &mut BTreeMap<String, EdgeWork>,
    removed: Vec<surreal_ck_native_signaling::meeting::EdgeKey>,
    local_join: &str,
) {
    for key in removed {
        let peer = if key.low_join == local_join {
            key.high_join
        } else {
            key.low_join
        };
        if let Some(work) = edges.remove(&peer) {
            let _ = media.detach_edge(&work.slot).await;
            let _ = work.edge.close().await;
        }
    }
}
/// 会议结束/离开时的资源释放：停采集、逐边 detach、关闭 transport。
/// 不能用 media.shutdown()——它把 MeetingMedia 永久置 stopped，
/// 之后同一 actor 再入会/开会会全报「通话已停止」。
async fn teardown(media: &mut MeetingMedia, edges: &mut BTreeMap<String, EdgeWork>) {
    for source in ALL_CALL_SOURCES {
        let _ = media.stop_capture(source).await;
    }
    for (_, work) in std::mem::take(edges) {
        let _ = media.detach_edge(&work.slot).await;
        let _ = work.edge.close().await;
    }
}

/// 平台默认采集源：UI 当前无设备选择器，集成层取系统默认设备；
/// 无采集栈的平台返回 None（调用方上报 UnsupportedPlatform）。
fn default_input(source: CallSource) -> Option<CaptureInput> {
    let video = VideoConfig {
        width: 1280,
        height: 720,
        fps: if source == CallSource::Screen { 15 } else { 30 },
    };
    #[cfg(target_os = "macos")]
    {
        Some(match source {
            CallSource::Microphone => CaptureInput::MacMicrophone { device_index: 0 },
            CallSource::Camera => CaptureInput::MacVideo {
                device_index: 0,
                video,
            },
            // 屏幕不是普通摄像头索引：AVFoundation 用伪设备名「Capture screen <n>」；
            // 无摄像头机型（如 CI VM）上设备序号不可预测，按名引用并交 TCC 授权。
            CallSource::Screen => CaptureInput::MacScreen {
                screen_index: 0,
                video,
            },
        })
    }
    #[cfg(target_os = "linux")]
    {
        Some(match source {
            CallSource::Microphone => CaptureInput::Microphone {
                source: "default".into(),
            },
            CallSource::Camera => CaptureInput::Camera {
                device: "/dev/video0".into(),
                video,
            },
            CallSource::Screen => CaptureInput::X11Screen {
                display: std::env::var("DISPLAY").unwrap_or_else(|_| ":0".into()),
                video,
            },
        })
    }
    #[cfg(target_os = "windows")]
    {
        Some(match source {
            CallSource::Microphone => CaptureInput::WindowsMicrophone {
                device: String::new(),
            },
            CallSource::Camera => CaptureInput::WindowsCamera {
                device: String::new(),
                video,
            },
            CallSource::Screen => CaptureInput::WindowsScreen { x: 0, y: 0, video },
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (source, video);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[component]
    fn ScopedUiDispatchFixture() -> impl IntoElement {
        let bridge = Bridge::new();
        // The actual shared gate and queue; no actor, device or network is
        // started. Keep the UI projection old while advancing the gate just
        // as start() does before it can emit the new LocalMember event.
        let scope = signal(Some(meeting::MeetingUiScope {
            identity_epoch: 1,
            actor_generation: 5,
            workspace: "fixture-old".into(),
            member_id: "fixture-member".into(),
        }));
        bridge.set_isolated_ui_test_generation(5);
        bridge
            .shared
            .running
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let send = bridge.scoped_sender(scope);
        assert!(send(MeetingCommand::Create));
        assert_eq!(
            bridge.shared.commands.try_recv().unwrap(),
            MeetingCommand::Create
        );
        bridge
            .state()
            .apply(MeetingUpdate::Error(MeetingError::Retryable {
                msg: "fixture".into(),
            }));
        let before = bridge.state().get();
        *bridge
            .shared
            .generation
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = 6;
        for command in [
            MeetingCommand::Create,
            MeetingCommand::CreateFor {
                member_id: "fixture-target".into(),
            },
            MeetingCommand::Join {
                room_code: "TESTROOM1".into(),
            },
            MeetingCommand::Invite {
                room_id: "fixture-room".into(),
                member_ids: vec!["fixture-target".into()],
            },
            MeetingCommand::RetryEdge {
                member_id: "fixture-target".into(),
                join_id: "fixture-join".into(),
            },
            MeetingCommand::StartShare,
            MeetingCommand::SetDevice {
                source: Source::Mic,
                on: true,
            },
            MeetingCommand::Leave,
            MeetingCommand::End,
        ] {
            assert!(!send(command));
            assert!(bridge.shared.commands.try_recv().is_err());
            assert_eq!(bridge.state().get(), before);
        }
        let stop = MeetingCommand::SetDevice {
            source: Source::Mic,
            on: false,
        };
        assert!(send(stop.clone()));
        assert_eq!(bridge.shared.commands.try_recv().unwrap(), stop);
        assert!(send(MeetingCommand::StopShare));
        assert_eq!(
            bridge.shared.commands.try_recv().unwrap(),
            MeetingCommand::StopShare
        );
        scope.set(Some(meeting::MeetingUiScope {
            identity_epoch: 2,
            actor_generation: 6,
            workspace: "fixture-new".into(),
            member_id: "fixture-member".into(),
        }));
        let contention = bridge
            .shared
            .generation
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let before_contention = bridge.state().get();
        assert!(!send(MeetingCommand::Create));
        assert_eq!(bridge.state().get(), before_contention);
        assert!(bridge.shared.commands.try_recv().is_err());
        drop(contention);
        assert!(send(MeetingCommand::Create));
        assert_eq!(
            bridge.shared.commands.try_recv().unwrap(),
            MeetingCommand::Create
        );
        bridge
            .shared
            .running
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(!send(MeetingCommand::Create));
        assert!(bridge.shared.commands.try_recv().is_err());
        text("meeting-scoped-dispatch-ok")
    }

    #[test]
    fn formal_meeting_sender_rejects_old_ui_generation_before_new_event() -> Result<(), String> {
        use nsh_engine::{EngineConfig, Root};
        let mut app =
            nsh_testing::Headless::start(EngineConfig::new(Root::of::<ScopedUiDispatchFixture>()))
                .map_err(|error| error.to_string())?;
        app.wait_for("meeting-scoped-dispatch-ok")?;
        Ok(())
    }

    #[test]
    fn a_queued_microphone_click_only_uses_its_original_live_publication_permit() {
        use surreal_ck_native_call::meeting::SpeechDeadline;
        let gate = SpeechAuthority::default();
        let confirm = |auth: &SpeechAuthority, room: &str, join: &str| {
            auth.confirm_for(
                room,
                join,
                SpeechDeadline::from_request(
                    Instant::now(),
                    SystemTime::now(),
                    Duration::from_secs(10),
                )
                .unwrap(),
            )
        };
        let seat = Some(("room-a", "join-a"));
        let click = || MeetingCommand::SetDevice {
            source: Source::Mic,
            on: true,
        };
        assert!(QueuedCommand::new(click(), &gate, seat).speech.is_none());
        assert!(confirm(&gate, "room-a", "join-a"));
        let old = QueuedCommand::new(click(), &gate, seat);
        assert!(gate.accepts(old.speech.as_ref().unwrap()));
        gate.revoke(SpeechLoss::Revoked);
        assert!(confirm(&gate, "room-a", "join-a"));
        assert!(!gate.accepts(old.speech.as_ref().unwrap()));
        let new_click = QueuedCommand::new(click(), &gate, seat);
        assert!(gate.accepts(new_click.speech.as_ref().unwrap()));
        gate.close();
        assert!(!confirm(&gate, "room-a", "join-a"));
        assert!(!gate.accepts(new_click.speech.as_ref().unwrap()));
        let different_session = SpeechAuthority::default();
        assert!(confirm(&different_session, "room-b", "join-b"));
        assert!(!different_session.accepts(new_click.speech.as_ref().unwrap()));
        assert!(
            QueuedCommand::new(click(), &different_session, seat)
                .speech
                .is_none()
        );
        let new_room = QueuedCommand::new(click(), &different_session, Some(("room-b", "join-b")));
        assert!(different_session.accepts(new_room.speech.as_ref().unwrap()));
    }

    #[test]
    fn managed_ice_refreshes_at_or_below_sixty_seconds() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(600);
        assert!(needs_ice_refresh(None, now));
        assert!(needs_ice_refresh(Some(now - Duration::from_secs(1)), now));
        assert!(needs_ice_refresh(Some(now + Duration::from_secs(60)), now));
        assert!(!needs_ice_refresh(Some(now + Duration::from_secs(61)), now));
    }

    #[test]
    fn only_a_failed_direct_round_automatically_falls_back() {
        assert_eq!(next_route(None, false, true), Some(Route::Direct));
        assert_eq!(next_route(Some((Route::Direct, false)), false, true), None);
        assert_eq!(next_route(Some((Route::Direct, true)), false, false), None);
        assert_eq!(
            next_route(Some((Route::Direct, true)), false, true),
            Some(Route::Relay)
        );
        assert_eq!(next_route(Some((Route::Relay, true)), false, true), None);
        assert_eq!(
            next_route(Some((Route::Relay, true)), true, true),
            Some(Route::Relay)
        );
        assert_eq!(
            next_route(Some((Route::Relay, true)), true, false),
            Some(Route::Direct)
        );
    }

    #[test]
    fn connected_without_observed_pair_does_not_report_direct() {
        assert_eq!(
            report_edge_path(ObservedRoute::Unknown, RTCPeerConnectionState::Connected),
            EdgeStatus::Unknown
        );
        assert_eq!(
            report_edge_path(ObservedRoute::Unknown, RTCPeerConnectionState::Connecting),
            EdgeStatus::Connecting
        );
        assert_eq!(
            report_edge_path(ObservedRoute::Direct, RTCPeerConnectionState::Connected),
            EdgeStatus::Direct
        );
        assert_eq!(
            report_edge_path(ObservedRoute::Relay, RTCPeerConnectionState::Connected),
            EdgeStatus::Relay
        );
    }
}
