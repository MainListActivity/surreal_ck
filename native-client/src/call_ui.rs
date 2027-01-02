//! 真实媒体控制面板。按钮发出请求与设备确认分离，失败不擦除采集隐私指示。
use crate::lang;
use crate::{
    bridge::Command,
    call_bridge::{self, Control, Notice, Source},
    ui,
};
use async_channel::Sender;
use nsh_base::theme;
use nsh_core::prelude::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Request {
    #[default]
    None,
    Start,
    Stop,
}

/// 只由明确的 Capture 通知修改 active；错误和断线只能增加不确定性。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct CaptureState {
    active: bool,
    request: Request,
    close_unconfirmed: bool,
}
impl CaptureState {
    fn attention(self) -> bool {
        self.active || self.request != Request::None || self.close_unconfirmed
    }
    fn can_start(self) -> bool {
        !self.attention()
    }
    fn requested(&mut self, start: bool) {
        self.request = if start { Request::Start } else { Request::Stop };
    }
    fn confirmed(&mut self, active: bool) {
        self.active = active;
        if !active {
            self.request = Request::None;
            self.close_unconfirmed = false;
        } else if self.request != Request::Stop {
            // 先前发出的停止请求不能被晚到的启动确认覆盖。
            self.request = Request::None;
        }
    }
    fn failed(&mut self) {
        if self.attention() {
            self.close_unconfirmed = true;
        }
        self.request = Request::None;
    }
    fn session_stopped(&mut self, _confirmed: bool) {
        // 总会话回执不能替代逐个设备的关闭通知。
        self.failed();
    }
    #[cfg(feature = "experimental-enterprise-media")]
    fn authoritative(&mut self, status: call_bridge::CapturePhase) {
        use call_bridge::CapturePhase;
        match status {
            CapturePhase::Stopped => self.confirmed(false),
            CapturePhase::Running => {
                self.confirmed(true);
                self.close_unconfirmed = false;
            }
            CapturePhase::Starting => self.requested(true),
            CapturePhase::Stopping => self.requested(false),
            CapturePhase::Unconfirmed => {
                self.close_unconfirmed = true;
                self.request = Request::None;
            }
        }
    }

    #[cfg(feature = "experimental-enterprise-media")]
    fn authoritative_operation(
        &mut self,
        status: call_bridge::CapturePhase,
        pending: PendingOperation,
        completed: u64,
        final_read: bool,
    ) -> bool {
        let clear = pending.completed_by(completed, final_read);
        let request = self.request;
        self.authoritative(status);
        if !clear {
            self.request = request;
        }
        clear
    }

    #[cfg(test)]
    fn label(self) -> &'static str {
        self.label_for(false)
    }
    fn label_for(self, english: bool) -> &'static str {
        if self.close_unconfirmed {
            lang::select(
                english,
                "关闭未获确认：设备可能仍在采集，请重试停止或检查系统隐私设置",
                "Closure not confirmed: the device may still be capturing. Retry stopping or check system privacy settings.",
            )
        } else if self.request == Request::Stop {
            lang::select(
                english,
                "正在请求停止，设备关闭尚未确认",
                "Stop requested; device closure is not confirmed yet.",
            )
        } else if self.active {
            lang::select(
                english,
                "采集已启动，向当前对端发送已启用",
                "Capture started; sending to the current peer is enabled.",
            )
        } else if self.request == Request::Start {
            lang::select(
                english,
                "正在启用设备，等待真实采集确认",
                "Enabling the device; waiting for actual capture confirmation.",
            )
        } else {
            lang::select(english, "未启用", "Not enabled")
        }
    }
}

fn index(source: Source) -> usize {
    match source {
        Source::Microphone => 0,
        Source::Camera => 1,
        Source::Screen => 2,
    }
}
fn name(source: Source) -> &'static str {
    name_for(source, false)
}
fn name_for(source: Source, english: bool) -> &'static str {
    match source {
        Source::Microphone => lang::select(english, "麦克风", "Microphone"),
        Source::Camera => lang::select(english, "摄像头", "Camera"),
        Source::Screen => lang::select(english, "屏幕共享", "Screen sharing"),
    }
}

#[cfg(feature = "experimental-enterprise-media")]
type EnterpriseCursor = (u64, u64, [(u64, u64); 3]);
#[cfg(feature = "experimental-enterprise-media")]
type PlaybackCursor = (u64, [(u64, u64); 3]);

#[cfg(feature = "experimental-enterprise-media")]
fn replay_source(
    previous: Option<(u64, u64)>,
    revision: u64,
    completed: u64,
    final_read: bool,
) -> bool {
    // final_read表示关闭后重新读取真实源状态，而非从关闭成功合成Stopped。
    final_read
        || previous.is_none_or(|(old_revision, old_completed)| {
            revision > old_revision || completed != old_completed
        })
}

#[cfg(feature = "experimental-enterprise-media")]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum PendingOperation {
    #[default]
    None,
    Unsubmitted {
        ticket: u64,
    },
    Submitted {
        ticket: u64,
        operation: u64,
    },
}
#[cfg(feature = "experimental-enterprise-media")]
impl PendingOperation {
    fn matches_ticket(self, value: u64) -> bool {
        matches!(self, Self::Unsubmitted { ticket } | Self::Submitted { ticket, .. } if ticket == value)
    }
    fn submitted(self, ticket: u64, operation: u64) -> Self {
        if self == (Self::Unsubmitted { ticket }) {
            Self::Submitted { ticket, operation }
        } else {
            self
        }
    }
    fn completed_by(self, operation: u64, final_read: bool) -> bool {
        final_read
            || match self {
                Self::None => true,
                Self::Unsubmitted { .. } => false,
                Self::Submitted {
                    operation: expected,
                    ..
                } => expected == operation,
            }
    }
}
#[cfg(feature = "experimental-enterprise-media")]
fn operation_slot(control: &Control) -> Option<usize> {
    match control.action() {
        Control::Start { source, .. } | Control::Stop(source) => Some(index(*source)),
        Control::RemoteAudio(_) => Some(3),
        Control::RemoteVideo(_) => Some(4),
        _ => None,
    }
}

#[derive(Clone, Copy)]
pub struct CallUi {
    expanded: Signal<bool>,
    selections: [Signal<String>; 3],
    requested_targets: [Signal<String>; 3],
    captures: [Signal<CaptureState>; 3],
    remote_audio: Signal<bool>,
    remote_video: Signal<bool>,
    audio_pending: Signal<Option<bool>>,
    video_pending: Signal<Option<bool>>,
    audio_unconfirmed: Signal<bool>,
    video_unconfirmed: Signal<bool>,
    camera_stream: Signal<Option<String>>,
    screen_stream: Signal<Option<String>>,
    camera_received: Signal<bool>,
    screen_received: Signal<bool>,
    status: Signal<String>,
    #[cfg(feature = "experimental-enterprise-media")]
    enterprise_snapshot: Signal<Option<EnterpriseCursor>>,
    #[cfg(feature = "experimental-enterprise-media")]
    enterprise_playback: Signal<Option<PlaybackCursor>>,
    #[cfg(feature = "experimental-enterprise-media")]
    enterprise_pending: Signal<[PendingOperation; 5]>,
    #[cfg(feature = "experimental-enterprise-media")]
    enterprise_ticket: Signal<u64>,
}
impl CallUi {
    /// 必须在 NSH 组件作用域内调用。设备字段、权限和接收开关不从环境自动填充。
    pub fn new() -> Self {
        Self {
            expanded: signal(false),
            selections: std::array::from_fn(|_| signal(String::new())),
            requested_targets: std::array::from_fn(|_| signal(String::new())),
            captures: std::array::from_fn(|_| signal(CaptureState::default())),
            remote_audio: signal(false),
            remote_video: signal(false),
            audio_pending: signal(None),
            video_pending: signal(None),
            audio_unconfirmed: signal(false),
            video_unconfirmed: signal(false),
            camera_stream: signal(None),
            screen_stream: signal(None),
            camera_received: signal(false),
            screen_received: signal(false),
            status: signal("设备未启用；远端音频和视频默认关闭。".into()),
            #[cfg(feature = "experimental-enterprise-media")]
            enterprise_snapshot: signal(None),
            #[cfg(feature = "experimental-enterprise-media")]
            enterprise_playback: signal(None),
            #[cfg(feature = "experimental-enterprise-media")]
            enterprise_pending: signal([PendingOperation::None; 5]),
            #[cfg(feature = "experimental-enterprise-media")]
            enterprise_ticket: signal(0),
        }
    }

    fn enterprise_pending_active(self) -> bool {
        #[cfg(feature = "experimental-enterprise-media")]
        {
            self.enterprise_pending
                .get()
                .iter()
                .any(|pending| *pending != PendingOperation::None)
        }
        #[cfg(not(feature = "experimental-enterprise-media"))]
        {
            false
        }
    }

    pub fn needs_stop(self) -> bool {
        self.captures.iter().any(|s| s.get().attention())
            || self.remote_audio.get()
            || self.remote_video.get()
            || self.audio_pending.get().is_some()
            || self.video_pending.get().is_some()
            || self.audio_unconfirmed.get()
            || self.video_unconfirmed.get()
            || self.enterprise_pending_active()
    }

    /// 企业采集只由可重放的真实watch驱动；普通Notice不得再写采集状态。
    /// false表示旧快照或旧会话风险尚未解决，调用者不得把它当作已切换会话。
    #[cfg(feature = "experimental-enterprise-media")]
    pub fn apply_enterprise_snapshot(self, snapshot: &call_bridge::EnterpriseCaptureState) -> bool {
        let previous = self.enterprise_snapshot.get_untracked();
        if let Some((session, revision, _)) = previous {
            if snapshot.session_id < session
                || (snapshot.session_id == session && snapshot.revision <= revision)
            {
                return false;
            }
            if snapshot.session_id != session && self.needs_stop() {
                self.status
                    .set("旧媒体会话仍有未确认的设备或播放状态，不能用新会话清除隐私警告。".into());
                return false;
            }
        }
        for (at, source) in snapshot.sources.iter().enumerate() {
            let prior = previous
                .filter(|(session, _, _)| *session == snapshot.session_id)
                .map(|(_, _, revisions)| revisions[at]);
            if !replay_source(
                prior,
                source.revision,
                source.completed_operation,
                snapshot.shutdown.is_some(),
            ) {
                continue;
            }
            let slot = index(source.source);
            let pending = self.enterprise_pending.get_untracked()[slot];
            let clear_pending =
                pending.completed_by(source.completed_operation, snapshot.shutdown.is_some());
            self.captures[slot].update(|state| {
                state.authoritative_operation(
                    source.status,
                    pending,
                    source.completed_operation,
                    snapshot.shutdown.is_some(),
                );
            });
            if clear_pending {
                self.enterprise_pending
                    .update(|pending| pending[slot] = PendingOperation::None);
            }
        }
        if let Some(playback) = &snapshot.playback {
            use call_bridge::CapturePhase;
            let prior = self
                .enterprise_playback
                .get_untracked()
                .filter(|(session, _)| *session == snapshot.session_id)
                .map(|(_, revisions)| revisions);
            let changed = |at: usize| {
                replay_source(
                    prior.map(|revisions| revisions[at]),
                    playback[at].revision,
                    playback[at].completed_operation,
                    snapshot.shutdown.is_some(),
                )
            };
            if changed(0) {
                let previous_pending = self.audio_pending.get_untracked();
                let clear_pending = self.enterprise_pending.get_untracked()[3]
                    .completed_by(playback[0].completed_operation, snapshot.shutdown.is_some());
                match playback[0].status {
                    CapturePhase::Stopped => {
                        self.remote_audio.set(false);
                        self.audio_pending.set(None);
                        self.audio_unconfirmed.set(false);
                    }
                    CapturePhase::Running => {
                        self.remote_audio.set(true);
                        self.audio_unconfirmed.set(false);
                        if self.audio_pending.get_untracked() == Some(true) {
                            self.audio_pending.set(None);
                        }
                    }
                    _ => {
                        self.audio_unconfirmed.set(true);
                        self.audio_pending.set(None);
                    }
                }
                if clear_pending {
                    self.enterprise_pending
                        .update(|pending| pending[3] = PendingOperation::None);
                } else {
                    self.audio_pending.set(previous_pending);
                }
            }
            if changed(1) || changed(2) {
                let previous_pending = self.video_pending.get_untracked();
                let pending = self.enterprise_pending.get_untracked()[4];
                let clear_pending = pending
                    .completed_by(playback[1].completed_operation, snapshot.shutdown.is_some())
                    && pending
                        .completed_by(playback[2].completed_operation, snapshot.shutdown.is_some());
                if playback[1..]
                    .iter()
                    .all(|source| source.status == CapturePhase::Stopped)
                {
                    self.remote_video.set(false);
                    self.video_pending.set(None);
                    self.video_unconfirmed.set(false);
                    self.camera_stream.set(None);
                    self.screen_stream.set(None);
                    self.camera_received.set(false);
                    self.screen_received.set(false);
                } else if playback[1..].iter().any(|source| {
                    !matches!(source.status, CapturePhase::Stopped | CapturePhase::Running)
                }) {
                    self.video_unconfirmed.set(true);
                    self.video_pending.set(None);
                } else {
                    self.remote_video.set(true);
                    self.video_unconfirmed.set(false);
                    if self.video_pending.get_untracked() == Some(true) {
                        self.video_pending.set(None);
                    }
                }
                if clear_pending {
                    self.enterprise_pending
                        .update(|pending| pending[4] = PendingOperation::None);
                } else {
                    self.video_pending.set(previous_pending);
                }
            }
            // 只使用权威控制回执附带的流ID。某一源已关闭时立刻移除该画面。
            let camera = if playback[1].status == CapturePhase::Running {
                snapshot.video_streams[0].clone()
            } else {
                None
            };
            let screen = if playback[2].status == CapturePhase::Running {
                snapshot.video_streams[1].clone()
            } else {
                None
            };
            if self.camera_stream.get_untracked() != camera {
                self.camera_received.set(false);
            }
            if self.screen_stream.get_untracked() != screen {
                self.screen_received.set(false);
            }
            self.camera_stream.set(camera);
            self.screen_stream.set(screen);
            self.enterprise_playback.set(Some((
                snapshot.session_id,
                playback
                    .each_ref()
                    .map(|source| (source.revision, source.completed_operation)),
            )));
        }
        self.enterprise_snapshot.set(Some((
            snapshot.session_id,
            snapshot.revision,
            snapshot
                .sources
                .each_ref()
                .map(|source| (source.revision, source.completed_operation)),
        )));
        if let Some(Err(error)) = &snapshot.shutdown {
            self.status
                .set(format!("媒体关闭未获确认：{error}。逐设备真实状态保留。"));
        } else if let Some(error) = &snapshot.backend_error {
            self.status
                .set(format!("媒体宿主报告错误：{error}。逐设备真实状态保留。"));
        }
        // 无独立播放快照的平台保留播放不确定性；从不由总shutdown结果清空。
        true
    }

    /// 仅把适配队列中的同一ticket绑定到实际入队operation_id。
    #[cfg(feature = "experimental-enterprise-media")]
    pub fn enterprise_control_submitted(self, control: &Control, operation: u64) {
        if let (Some(slot), Some(ticket)) = (operation_slot(control), control.ticket()) {
            self.enterprise_pending.update(|pending| {
                pending[slot] = pending[slot].submitted(ticket, operation);
            });
        }
    }

    /// 仅用于handle明确返回“未入队”；旧ticket不能撤销新请求。
    #[cfg(feature = "experimental-enterprise-media")]
    pub fn enterprise_control_rejected(self, control: &Control, message: &str) {
        if let Some(slot) = operation_slot(control) {
            let Some(ticket) = control.ticket() else {
                return;
            };
            if !self.enterprise_pending.get_untracked()[slot].matches_ticket(ticket) {
                return;
            }
            self.enterprise_pending
                .update(|pending| pending[slot] = PendingOperation::None);
            if slot < 3 {
                self.captures[slot].update(|state| state.request = Request::None);
            } else if slot == 3 {
                self.audio_pending.set(None);
            } else {
                self.video_pending.set(None);
            }
        }
        self.status.set(format!(
            "媒体请求未入队：{message}。已保留真实设备与播放状态。"
        ));
    }

    pub fn event(self, notice: Notice) {
        #[cfg(feature = "experimental-enterprise-media")]
        if self.enterprise_snapshot.get_untracked().is_some() {
            match &notice {
                Notice::Capture { .. }
                | Notice::Stopped { .. }
                | Notice::RemoteAudio(_)
                | Notice::RemoteVideo { .. }
                | Notice::VideoPresented(_)
                | Notice::RemoteEnded(_) => return,
                #[cfg(all(target_os = "android", feature = "android-native-media"))]
                Notice::CapturePending(_)
                | Notice::CaptureStopping(_)
                | Notice::CaptureUnconfirmed(_) => return,
                Notice::Failed { message, .. } | Notice::PlaybackFailed { message, .. } => {
                    self.status
                        .set(format!("媒体操作失败：{message}。采集状态以权威快照为准。"));
                    return;
                }
            }
        }
        match notice {
            #[cfg(all(target_os = "android", feature = "android-native-media"))]
            Notice::CapturePending(source) => self.captures[index(source)].update(|state| {
                if state.request != Request::Stop {
                    state.requested(true);
                }
            }),
            #[cfg(all(target_os = "android", feature = "android-native-media"))]
            Notice::CaptureStopping(source) => {
                self.captures[index(source)].update(|state| state.requested(false))
            }
            #[cfg(all(target_os = "android", feature = "android-native-media"))]
            Notice::CaptureUnconfirmed(source) => self.captures[index(source)].update(|state| {
                state.close_unconfirmed = true;
                state.request = Request::None;
            }),
            Notice::Capture { source, active } => {
                self.captures[index(source)].update(|state| state.confirmed(active));
                self.status.set(format!(
                    "{}{}。",
                    name(source),
                    if active {
                        "已确认开始采集"
                    } else {
                        "已确认停止采集"
                    }
                ));
            }
            Notice::RemoteVideo {
                enabled,
                camera_stream,
                screen_stream,
            } => {
                self.remote_video.set(enabled);
                if self.video_pending.get_untracked() == Some(enabled) {
                    self.video_pending.set(None);
                }
                self.video_unconfirmed.set(false);
                self.camera_stream
                    .set(if enabled { camera_stream } else { None });
                self.screen_stream
                    .set(if enabled { screen_stream } else { None });
                self.camera_received.set(false);
                self.screen_received.set(false);
                self.status.set(
                    if enabled {
                        "已允许远端视频，等待真实解码帧。"
                    } else {
                        "远端视频已关闭，原生画面已清除。"
                    }
                    .into(),
                );
            }
            Notice::RemoteAudio(enabled) => {
                self.remote_audio.set(enabled);
                if self.audio_pending.get_untracked() == Some(enabled) {
                    self.audio_pending.set(None);
                }
                self.audio_unconfirmed.set(false);
                self.status.set(
                    if enabled {
                        "已允许播放远端音频；本机麦克风不会因此启用。"
                    } else {
                        "远端音频播放已关闭。"
                    }
                    .into(),
                );
            }
            Notice::VideoPresented(source) => match source {
                Source::Camera => self.camera_received.set(true),
                Source::Screen => self.screen_received.set(true),
                Source::Microphone => {}
            },
            Notice::RemoteEnded(source) => {
                match source {
                    Source::Camera => {
                        self.camera_stream.set(None);
                        self.camera_received.set(false);
                    }
                    Source::Screen => {
                        self.screen_stream.set(None);
                        self.screen_received.set(false);
                    }
                    Source::Microphone => {}
                }
                self.status.set(format!("对方的{}轨已结束。", name(source)));
            }
            Notice::PlaybackFailed { source, message } => {
                // 对端坏帧/本地播放失败不等于同名本机采集器失去关闭确认。
                if self.audio_pending.get_untracked().is_some() {
                    self.audio_unconfirmed.set(true);
                }
                if self.video_pending.get_untracked().is_some() {
                    self.video_unconfirmed.set(true);
                }
                self.audio_pending.set(None);
                self.video_pending.set(None);
                let track = source.map(name).unwrap_or("媒体");
                self.status.set(format!(
                    "远端{track}播放操作失败：{message}。本机采集状态未改变。"
                ));
            }
            Notice::Failed { source, message } => {
                if self.audio_pending.get_untracked().is_some() {
                    self.audio_unconfirmed.set(true);
                }
                if self.video_pending.get_untracked().is_some() {
                    self.video_unconfirmed.set(true);
                }
                if let Some(source) = source {
                    self.captures[index(source)].update(CaptureState::failed);
                } else {
                    for state in self.captures {
                        state.update(CaptureState::failed);
                    }
                }
                self.audio_pending.set(None);
                self.video_pending.set(None);
                self.status.set(format!(
                    "媒体操作失败：{message}。采集关闭以设备确认通知为准。"
                ));
            }
            Notice::Stopped { confirmed, message } => {
                // 总会话结束不是单个设备的关闭回执；若遗漏 Capture(false)，保留醒目警示。
                for state in self.captures {
                    state.update(|state| state.session_stopped(confirmed));
                }
                if self.audio_pending.get_untracked().is_some() {
                    self.audio_unconfirmed.set(true);
                }
                if self.video_pending.get_untracked().is_some() {
                    self.video_unconfirmed.set(true);
                }
                self.audio_pending.set(None);
                self.video_pending.set(None);
                self.camera_stream.set(None);
                self.screen_stream.set(None);
                self.camera_received.set(false);
                self.screen_received.set(false);
                self.audio_unconfirmed.set(
                    !confirmed
                        && (self.remote_audio.get_untracked()
                            || self.audio_unconfirmed.get_untracked()),
                );
                self.video_unconfirmed.set(
                    !confirmed
                        && (self.remote_video.get_untracked()
                            || self.video_unconfirmed.get_untracked()),
                );
                if confirmed {
                    self.remote_audio.set(false);
                    self.remote_video.set(false);
                }
                self.status.set(message.unwrap_or_else(|| {
                    if confirmed {
                        "媒体会话已结束；本机设备状态以上方逐项确认指示为准。".into()
                    } else {
                        "媒体关闭未获确认，请检查设备状态并重试停止。".into()
                    }
                }));
            }
        }
    }

    /// 连接断开不等于设备已关闭。必须继续接收 bridge 的媒体关闭通知。
    pub fn disconnected(self) {
        for (slot, state) in self.captures.into_iter().enumerate() {
            let _ = slot;
            state.update(|state| {
                let request = state.request;
                state.failed();
                #[cfg(feature = "experimental-enterprise-media")]
                if self.enterprise_pending.get_untracked()[slot] != PendingOperation::None {
                    state.request = request;
                }
                #[cfg(not(feature = "experimental-enterprise-media"))]
                let _ = request;
            });
        }
        if self.remote_audio.get_untracked() || self.audio_pending.get_untracked().is_some() {
            self.audio_unconfirmed.set(true);
        }
        if self.remote_video.get_untracked() || self.video_pending.get_untracked().is_some() {
            self.video_unconfirmed.set(true);
        }
        #[cfg(feature = "experimental-enterprise-media")]
        {
            if self.enterprise_pending.get_untracked()[3] == PendingOperation::None {
                self.audio_pending.set(None);
            }
            if self.enterprise_pending.get_untracked()[4] == PendingOperation::None {
                self.video_pending.set(None);
            }
        }
        #[cfg(not(feature = "experimental-enterprise-media"))]
        {
            self.audio_pending.set(None);
            self.video_pending.set(None);
        }
        self.camera_stream.set(None);
        self.screen_stream.set(None);
        self.status
            .set("连接已断开，等待媒体关闭确认；不会把断线当成设备已关闭。".into());
    }

    fn send(self, sender: &Sender<Command>, control: Control) -> bool {
        #[cfg(feature = "experimental-enterprise-media")]
        if self.enterprise_snapshot.get_untracked().is_some() {
            let Some(ticket) = self.enterprise_ticket.get_untracked().checked_add(1) else {
                self.status
                    .set("媒体UI请求编号耗尽，请停止并重启客户端。".into());
                return false;
            };
            self.enterprise_ticket.set(ticket);
            let slot = operation_slot(&control);
            if sender
                .try_send(Command::Media(Control::Tagged {
                    ticket,
                    control: Box::new(control),
                }))
                .is_ok()
            {
                if let Some(slot) = slot {
                    self.enterprise_pending
                        .update(|pending| pending[slot] = PendingOperation::Unsubmitted { ticket });
                }
                return true;
            }
            self.status
                .set("媒体请求未送出：控制队列繁忙或已关闭。设备状态没有改变，请重试。".into());
            return false;
        }
        if sender.try_send(Command::Media(control)).is_ok() {
            true
        } else {
            self.status
                .set("媒体请求未送出：控制队列繁忙或已关闭。设备状态没有改变，请重试。".into());
            false
        }
    }

    fn start(self, sender: &Sender<Command>, source: Source) {
        let slot = index(source);
        let selection = self.selections[slot].get_untracked().trim().to_owned();
        if selection.is_empty() || !self.captures[slot].get_untracked().can_start() {
            return;
        }
        if self.send(
            sender,
            Control::Start {
                source,
                selection: selection.clone(),
            },
        ) {
            self.requested_targets[slot].set(selection);
            self.captures[slot].update(|state| state.requested(true));
        }
    }

    fn stop(self, sender: &Sender<Command>, source: Source) {
        if self.send(sender, Control::Stop(source)) {
            self.captures[index(source)].update(|state| state.requested(false));
        }
    }

    pub fn occupied_sources(self) -> Vec<Source> {
        [Source::Microphone, Source::Camera, Source::Screen]
            .into_iter()
            .filter(|source| self.captures[index(*source)].get().attention())
            .collect()
    }

    pub fn stop_control(self, sender: Sender<Command>, source: Source) -> impl IntoElement {
        ui::reactive_danger(
            match source {
                Source::Microphone => lang::label("关闭麦克风", "Turn off microphone"),
                Source::Camera => lang::label("关闭摄像头", "Turn off camera"),
                Source::Screen => lang::label("停止共享", "Stop sharing"),
            },
            move || !self.captures[index(source)].get().attention(),
            move || self.stop(&sender, source),
        )
    }

    fn privacy_text(self, source: Source) -> String {
        let slot = index(source);
        let state = self.captures[slot].get();
        let target = self.requested_targets[slot].get();
        if state.attention() && !target.is_empty() {
            if lang::english() {
                format!(
                    "{} · {} · Target: {}",
                    name_for(source, true),
                    state.label_for(true),
                    target
                )
            } else {
                format!(
                    "{} · {} · 目标：{}",
                    name(source),
                    state.label_for(false),
                    target
                )
            }
        } else {
            format!(
                "{} · {}",
                name_for(source, lang::english()),
                state.label_for(lang::english())
            )
        }
    }

    /// 若外部另做折叠，必须把此视图放在折叠区外，避免隐藏采集风险。
    pub fn privacy_view(self) -> impl IntoElement {
        view()
            .gap_1()
            .child(self.privacy_line(Source::Microphone))
            .child(self.privacy_line(Source::Camera))
            .child(self.privacy_line(Source::Screen))
            .child(when(
                move || self.audio_unconfirmed.get() || self.video_unconfirmed.get(),
                || {
                    text(lang::label("远端媒体关闭未获确认，请关闭接收或断开并检查本机播放状态。", "Remote media closure is not confirmed. Turn off reception or disconnect and check local playback."))
                        .text_color(move || theme().destructive)
                },
            ))
    }

    fn privacy_line(self, source: Source) -> impl IntoElement {
        let slot = index(source);
        text(move || self.privacy_text(source)).text_color(move || {
            if self.captures[slot].get().attention() {
                theme().destructive
            } else {
                theme().muted_foreground
            }
        })
    }

    /// 自带默认折叠的设置区。外层隐私指示和停止按钮始终可见，不要再隐藏整个返回视图。
    pub fn view(self, sender: Sender<Command>, connected: Signal<bool>) -> impl IntoElement {
        let mic_stop = sender.clone();
        let camera_stop = sender.clone();
        let screen_stop = sender.clone();
        let audio_on = sender.clone();
        let audio_off = sender.clone();
        let video_on = sender.clone();
        let video_off = sender.clone();
        let camera_start = sender.clone();
        let mic_start = sender.clone();
        let android_controls = sender.clone();
        let screen_start = sender;
        view().gap_2().p_3().border_1()
            .border_color(move || theme().border).rounded(move || theme().radius)
            .child(text(lang::label("原生媒体", "Native media")).text_size(px(16.0)))
            .child(when(call_bridge::experimental_video_host, || {
                text(lang::label("实验原生视频宿主：尚未通过本平台设备与画面验收，请勿作为正式发布功能。", "Experimental native video host: devices and video have not been verified on this platform. Do not treat this as a released feature."))
                    .text_color(move || theme().destructive)
            }))
            .child(self.privacy_view())
            .child(text(move || display_status(lang::english(), &self.status.get())).text_color(move || theme().muted_foreground))
            .child(self.android_controls(android_controls, connected))
            .child(when(|| !call_bridge::capture_supported() && !call_bridge::android_media_supported(), || {
                text(move || if cfg!(target_os = "android") {
                    lang::copy("Android 媒体宿主尚未接通，不能启用摄像头、麦克风、屏幕共享或远端播放。", "The Android media host is not connected. Camera, microphone, screen sharing and remote playback cannot be enabled.")
                } else {
                    lang::copy("此平台尚未接通媒体采集和播放。", "Media capture and playback are not connected on this platform.")
                }).text_color(move || theme().muted_foreground)
            }))
            .child(when(call_bridge::capture_supported, move || {
                let mic_stop = mic_stop.clone();
                let camera_stop = camera_stop.clone();
                let screen_stop = screen_stop.clone();
                let video_on = video_on.clone();
                let video_off = video_off.clone();
                view().gap_2()
                    .child(view().flex_row().gap_2()
                        .child(ui::reactive_action(lang::label("停止麦克风", "Stop microphone"), move || !self.captures[0].get().attention() || self.captures[0].get().request == Request::Stop, move || self.stop(&mic_stop, Source::Microphone)))
                        .child(ui::reactive_action(lang::label("停止摄像头", "Stop camera"), move || !self.captures[1].get().attention() || self.captures[1].get().request == Request::Stop, move || self.stop(&camera_stop, Source::Camera)))
                        .child(ui::reactive_action(lang::label("停止屏幕共享", "Stop screen sharing"), move || !self.captures[2].get().attention() || self.captures[2].get().request == Request::Stop, move || self.stop(&screen_stop, Source::Screen))))
                    .child(ui::reactive_action(lang::label("展开/收起媒体设备与接收设置", "Expand/collapse media device and reception settings"), || false, move || self.expanded.set(!self.expanded.get_untracked())))
                    .child(view().gap_3().style_when(move || !self.expanded.get(), |style| style.hidden())
                        .child(text(lang::label("所有采集默认关闭。填写已确认的设备或区域后，点击开始才会访问设备并向当前对端发送；收起设置不会停止采集。", "All capture is off by default. Enter a confirmed device or area, then press Start to access it and send to the current peer. Collapsing settings does not stop capture.")))
                        .child(self.capture_controls(Source::Microphone, mic_start.clone(), connected))
                        .child(self.capture_controls(Source::Camera, camera_start.clone(), connected))
                        .child(self.capture_controls(Source::Screen, screen_start.clone(), connected))
                        .child(text(lang::label("远端接收单独授权，不会开启本机设备。", "Remote reception is authorized separately and does not enable local devices.")))
                        .child(text(move || if lang::english() { format!("Remote audio: {}", reception_label_for(self.remote_audio.get(), self.audio_pending.get(), self.audio_unconfirmed.get(), true)) } else { format!("远端音频：{}", reception_label_for(self.remote_audio.get(), self.audio_pending.get(), self.audio_unconfirmed.get(), false)) }))
                        .child(view().flex_row().gap_2()
                            .child(ui::reactive_action(lang::label("允许远端音频", "Allow remote audio"), move || !connected.get() || self.remote_audio.get() || self.audio_pending.get().is_some() || self.audio_unconfirmed.get(), {
                                let sender = audio_on.clone();
                                move || { if self.send(&sender, Control::RemoteAudio(true)) { self.audio_pending.set(Some(true)); } }
                            }))
                            .child(ui::reactive_action(lang::label("关闭远端音频", "Turn off remote audio"), move || self.audio_pending.get() == Some(false) || (!self.remote_audio.get() && self.audio_pending.get().is_none() && !self.audio_unconfirmed.get()), {
                                let sender = audio_off.clone();
                                move || { if self.send(&sender, Control::RemoteAudio(false)) { self.audio_pending.set(Some(false)); } }
                            })))
                        .child(text(move || if lang::english() { format!("Remote video: {}", reception_label_for(self.remote_video.get(), self.video_pending.get(), self.video_unconfirmed.get(), true)) } else { format!("远端视频：{}", reception_label_for(self.remote_video.get(), self.video_pending.get(), self.video_unconfirmed.get(), false)) }))
                        .child(when(|| !call_bridge::video_supported(), || text(lang::label("此平台尚未实现原生视频纹理，不能接收显示远端视频；不会用占位图冒充视频。", "Native video textures are not implemented on this platform. Remote video cannot be received and displayed; placeholders will not be passed off as video."))))
                        .child(when(call_bridge::video_supported, move || {
                            view().flex_row().gap_2()
                                .child(ui::reactive_action(lang::label("允许远端视频", "Allow remote video"), move || !connected.get() || self.remote_video.get() || self.video_pending.get().is_some() || self.video_unconfirmed.get(), {
                                    let sender = video_on.clone();
                                    move || { if self.send(&sender, Control::RemoteVideo(true)) { self.video_pending.set(Some(true)); } }
                                }))
                                .child(ui::reactive_action(lang::label("关闭远端视频", "Turn off remote video"), move || self.video_pending.get() == Some(false) || (!self.remote_video.get() && self.video_pending.get().is_none() && !self.video_unconfirmed.get()), {
                                    let sender = video_off.clone();
                                    move || { if self.send(&sender, Control::RemoteVideo(false)) { self.video_pending.set(Some(false)); } }
                                }))
                        })))
            }))
            // 接收画面不在设置折叠区，摄像头和屏幕使用各自的真实原生流节点。
            .child(self.remote_view(Source::Camera))
            .child(self.remote_view(Source::Screen))
    }

    fn android_controls(
        self,
        sender: Sender<Command>,
        connected: Signal<bool>,
    ) -> impl IntoElement {
        #[cfg(all(target_os = "android", feature = "android-native-media"))]
        {
            let open = sender.clone();
            when(call_bridge::android_media_supported, move || {
                let open = open.clone();
                let stop = sender.clone();
                view().gap_2()
                    .child(text(lang::label("原生通话页逐项申请系统权限并控制采集、接收和Surface画面；打开页面不会自动启用设备。", "The native call page requests system permissions and controls capture, reception, and Surface video item by item. Opening it will not enable devices automatically.")))
                    .child(ui::reactive_action(lang::label("打开原生通话控制", "Open native call controls"), move || !connected.get(), move || { self.send(&open, Control::OpenNativeMedia); }))
                    .child(ui::reactive_action(lang::label("停止全部Android媒体", "Stop all Android media"), move || !connected.get() && !self.captures.iter().any(|s| s.get().attention()), move || { self.send(&stop, Control::StopAllNativeMedia); }))
                    .child(text(lang::label("停止全部媒体后需重新建立连接才能再打开通话，现有聊天连接保留。", "After stopping all media, reconnect before opening the call again. The existing chat connection is retained.")))
            }).into_element()
        }
        #[cfg(not(all(target_os = "android", feature = "android-native-media")))]
        {
            let _ = (self, sender, connected);
            view().into_element()
        }
    }

    fn capture_controls(
        self,
        source: Source,
        sender: Sender<Command>,
        connected: Signal<bool>,
    ) -> impl IntoElement {
        let slot = index(source);
        let language = lang::current();
        let hint = move || selection_labels(source, language.get()).0;
        let placeholder = move || selection_labels(source, language.get()).1;
        let button = move || selection_labels(source, language.get()).2;
        view()
            .gap_1()
            .child(text(hint).text_color(move || theme().muted_foreground))
            .child(ui::reactive_field(self.selections[slot], placeholder))
            .child(when(
                move || source == Source::Screen,
                move || {
                    text(move || screen_scope_for(&self.selections[slot].get(), lang::english()))
                        .text_color(move || theme().destructive)
                },
            ))
            .child(ui::reactive_action(
                button,
                move || {
                    !connected.get()
                        || !self.captures[slot].get().can_start()
                        || self.selections[slot].get().trim().is_empty()
                },
                move || self.start(&sender, source),
            ))
    }

    fn remote_view(self, source: Source) -> impl IntoElement {
        let (stream, received, title) = match source {
            Source::Camera => (
                self.camera_stream,
                self.camera_received,
                lang::label("对方摄像头", "Peer camera"),
            ),
            Source::Screen => (
                self.screen_stream,
                self.screen_received,
                lang::label("对方屏幕共享", "Peer screen sharing"),
            ),
            Source::Microphone => unreachable!("音频不创建视频视图"),
        };
        when(
            move || {
                call_bridge::video_supported() && self.remote_video.get() && stream.get().is_some()
            },
            move || {
                view()
                    .gap_1()
                    .child(text(title))
                    .child(
                        text(move || {
                            #[cfg(feature = "experimental-enterprise-media")]
                            if self.enterprise_snapshot.get().is_some() {
                                return lang::copy("原生视频画面；是否收到帧以实际画面为准", "Native video; the actual image indicates whether frames are received.");
                            }
                            if received.get() {
                                lang::copy("已收到真实解码帧", "Actual decoded frames received")
                            } else {
                                lang::copy("等待对端视频帧", "Waiting for the peer’s video frames")
                            }
                        })
                        .text_color(move || theme().muted_foreground),
                    )
                    .child(
                        native(surreal_ck_native_video_view::COMPONENT_NAME)
                            .prop("streamId", move || {
                                serde_json::Value::String(stream.get().unwrap_or_default())
                            })
                            .w(px(320.0))
                            .h(px(180.0))
                            .on_native_event(move |event: &NativeEvent| {
                                if event.name.as_ref() == "error" {
                                    self.status.set(format!("原生视频视图错误：{}", event.data));
                                }
                            }),
                    )
            },
        )
    }
}

#[cfg(test)]
fn reception_label(enabled: bool, pending: Option<bool>, unconfirmed: bool) -> &'static str {
    reception_label_for(enabled, pending, unconfirmed, false)
}
fn reception_label_for(
    enabled: bool,
    pending: Option<bool>,
    unconfirmed: bool,
    english: bool,
) -> &'static str {
    if unconfirmed {
        return lang::select(
            english,
            "状态未确认，请先重试关闭",
            "State unconfirmed; retry turning it off first.",
        );
    }
    match pending {
        Some(true) => lang::select(english, "允许请求待确认", "Allow request unconfirmed"),
        Some(false) => lang::select(english, "关闭请求待确认", "Stop request unconfirmed"),
        None if enabled => lang::select(english, "已允许", "Allowed"),
        None => lang::select(english, "关闭", "Off"),
    }
}

fn selection_labels(source: Source, english: bool) -> (&'static str, &'static str, &'static str) {
    match source {
        Source::Microphone => (
            if cfg!(target_os = "linux") {
                lang::select(
                    english,
                    "麦克风：填写已确认的 PulseAudio / PipeWire-Pulse source 名称。",
                    "Microphone: enter the confirmed PulseAudio/PipeWire-Pulse source name.",
                )
            } else if cfg!(target_os = "windows") {
                lang::select(
                    english,
                    "麦克风：填写已确认的 DirectShow 音频设备名。",
                    "Microphone: enter the confirmed DirectShow audio device name.",
                )
            } else {
                lang::select(
                    english,
                    "麦克风：填写已确认的 AVFoundation 音频设备索引，并确认系统麦克风授权。",
                    "Microphone: enter the confirmed AVFoundation audio device index and check system microphone permission.",
                )
            },
            lang::select(
                english,
                "明确选择麦克风设备，不自动使用默认设备",
                "Explicitly choose a microphone; the default is not selected automatically.",
            ),
            lang::select(
                english,
                "开始麦克风采集并发送",
                "Start capturing and sending microphone audio",
            ),
        ),
        Source::Camera => (
            if cfg!(target_os = "linux") {
                lang::select(
                    english,
                    "摄像头：填写已确认的 /dev/videoN 节点，发送 640×360、15fps 的真实视频。",
                    "Camera: enter the confirmed /dev/videoN node; sends actual 640×360 video at 15fps.",
                )
            } else if cfg!(target_os = "windows") {
                lang::select(
                    english,
                    "摄像头：填写已确认的 DirectShow 视频设备名，发送 640×360、15fps。",
                    "Camera: enter the confirmed DirectShow video device name; sends 640×360 at 15fps.",
                )
            } else {
                lang::select(
                    english,
                    "摄像头：填写已确认的 AVFoundation 摄像头索引，确认系统相机授权，发送 640×360、15fps。",
                    "Camera: enter the confirmed AVFoundation camera index; check camera permission. Sends 640×360 at 15fps.",
                )
            },
            lang::select(english, "明确选择摄像头设备", "Explicitly choose a camera"),
            lang::select(
                english,
                "开始摄像头采集并发送",
                "Start capturing and sending camera video",
            ),
        ),
        Source::Screen => (
            if cfg!(target_os = "linux") {
                lang::select(
                    english,
                    "仅 X11 区域共享：填写 display.screen+x,y，例如 :0.0+0,0。Wayland 门户未实现，不能绕过。",
                    "X11 region sharing only: enter display.screen+x,y, for example :0.0+0,0. The Wayland portal is not implemented and cannot be bypassed.",
                )
            } else if cfg!(target_os = "windows") {
                lang::select(
                    english,
                    "桌面区域共享：填写明确的左上角 x,y 坐标，不是窗口选择器。",
                    "Desktop region sharing: enter explicit top-left x,y coordinates; this is not a window picker.",
                )
            } else {
                lang::select(
                    english,
                    "填写已确认的 AVFoundation 屏幕索引；此操作发送所选屏幕内容，先确认屏幕录制授权。",
                    "Enter the confirmed AVFoundation screen index. This sends the selected screen; first confirm screen recording permission.",
                )
            },
            lang::select(
                english,
                "明确选择共享区域或屏幕，不自动填入",
                "Explicitly choose the region or screen; nothing is filled in automatically.",
            ),
            lang::select(
                english,
                "开始所选屏幕采集并发送",
                "Start capturing and sending the selected screen",
            ),
        ),
    }
}

#[cfg(test)]
fn screen_scope(selection: &str) -> String {
    screen_scope_for(selection, false)
}
fn screen_scope_for(selection: &str, english: bool) -> String {
    let selected = selection.trim();
    if selected.is_empty() {
        return lang::select(
            english,
            "尚未选择共享范围，不会采集屏幕。",
            "No sharing area selected. The screen will not be captured.",
        )
        .into();
    }
    if cfg!(target_os = "linux") {
        if english {
            format!(
                "Sends a 640×360 pixel X11 region starting at {selected}, at 15fps. This is neither the full screen nor a window picker. Check the area for sensitive content first."
            )
        } else {
            format!(
                "将发送 X11 {selected} 起点的 640×360 像素区域，15fps；不是整个屏幕，也不是窗口选择器。请先核对区域内没有敏感内容。"
            )
        }
    } else if cfg!(target_os = "windows") {
        if english {
            format!(
                "Sends a 640×360 pixel desktop region starting at ({selected}), at 15fps. This is neither the full screen nor a window picker. Check the area for sensitive content first."
            )
        } else {
            format!(
                "将发送桌面 ({selected}) 起点的 640×360 像素区域，15fps；不是整个屏幕，也不是窗口选择器。请先核对区域内没有敏感内容。"
            )
        }
    } else {
        if english {
            format!(
                "Sends the full image of confirmed screen index {selected}, scaled to 640×360 at 15fps. Check for sensitive content first."
            )
        } else {
            format!(
                "将发送已确认屏幕索引 {selected} 的完整画面，缩放为 640×360、15fps。请先核对屏幕内没有敏感内容。"
            )
        }
    }
}

/// Translate known client media diagnostics at display time, never change the actor messages or device status.
pub(crate) fn display_status(english: bool, value: &str) -> String {
    display_status_depth(english, value, 0)
}

fn display_status_depth(english: bool, value: &str, depth: u8) -> String {
    if !english || depth >= 5 {
        return value.to_owned();
    }
    let exact = match value {
        "视频帧尺寸超出允许范围" => "Video frame dimensions exceed the allowed range.",
        "RGBA 行跨度或缓冲区长度不正确" => "Invalid RGBA stride or buffer length.",
        "视频帧缓冲区超过内存上限" => {
            "The video frame buffer exceeds the memory limit."
        }
        "视频流已经关闭" => "The video stream is closed.",
        "视频流数量已达上限" => "The video stream limit was reached.",
        "视频流不存在或已关闭" => "The video stream does not exist or is closed.",
        "无效的会议标识" => "Invalid meeting identifier.",
        "无效的边端点" => "Invalid connection endpoint.",
        "协商状态或轮次不匹配" => "Negotiation state or attempt does not match.",
        "协商已过期" => "Negotiation expired.",
        "应答未绑定原始 offer" => "The answer is not bound to the original offer.",
        "未配置授权中继" => "No authorized relay configured.",
        "传输操作失败" => "Transport operation failed.",
        "设备正被占用" => "The device is in use.",
        "通话已停止" => "The call has stopped.",
        "媒体必须在 SDP 协商前且只附加一次" => {
            "Media must be attached once, before SDP negotiation."
        }
        "采集类型与所选轨不匹配" => "Capture type does not match the selected track.",
        "无效的媒体帧或配置" => "Invalid media frame or configuration.",
        "媒体操作超时" => "Media operation timed out.",
        "设备未启用；远端音频和视频默认关闭。" => {
            "Devices are not enabled; remote audio and video are off by default."
        }
        "旧媒体会话仍有未确认的设备或播放状态，不能用新会话清除隐私警告。" => {
            "The previous media session has unconfirmed device or playback state. A new session cannot clear the privacy warning."
        }
        "已允许远端视频，等待真实解码帧。" => {
            "Remote video allowed; waiting for actual decoded frames."
        }
        "远端视频已关闭，原生画面已清除。" => {
            "Remote video is off and the native image has been cleared."
        }
        "已允许播放远端音频；本机麦克风不会因此启用。" => {
            "Remote audio playback allowed. This does not enable the local microphone."
        }
        "远端音频播放已关闭。" => "Remote audio playback is off.",
        "媒体会话已结束；本机设备状态以上方逐项确认指示为准。" => {
            "Media session ended. See the individual device confirmation indicators above."
        }
        "媒体关闭未获确认，请检查设备状态并重试停止。" => {
            "Media closure was not confirmed. Check device status and retry stopping."
        }
        "连接已断开，等待媒体关闭确认；不会把断线当成设备已关闭。" => {
            "Disconnected; waiting for media closure confirmation. Disconnection does not mean devices are closed."
        }
        "媒体UI请求编号耗尽，请停止并重启客户端。" => {
            "Media UI request identifiers are exhausted. Stop and restart the client."
        }
        "媒体请求未送出：控制队列繁忙或已关闭。设备状态没有改变，请重试。" => {
            "Media request not sent: the control queue is busy or closed. Device state did not change. Retry."
        }
        "平台未实现权威采集状态" => {
            "Authoritative capture state is not implemented on this platform."
        }
        "媒体控制任务结束，设备停止未确认" => {
            "The media control task ended; device stop is not confirmed."
        }
        "成员会话已失效或正在关闭，媒体未启动" => {
            "The member session is invalid or closing. Media did not start."
        }
        "媒体操作编号耗尽，已请求停止，请重启客户端" => {
            "Media operation identifiers are exhausted. Stop requested; restart the client."
        }
        "媒体操作队列已满或已关闭，请重试" => {
            "The media operation queue is full or closed. Retry."
        }
        "此平台未接通企业原生媒体；不会协商或启用设备" => {
            "Native enterprise media is not connected on this platform. No negotiation or devices will be enabled."
        }
        "成员会话已失效，媒体未建立" => {
            "The member session is invalid; media was not established."
        }
        "媒体会话编号已耗尽，请重启客户端" => {
            "Media session identifiers are exhausted. Restart the client."
        }
        "采集终态发布未获确认；不能确认设备停止" => {
            "The final capture state was not confirmed. Device stop cannot be confirmed."
        }
        "媒体关闭任务异常，设备停止未确认" => {
            "The media close task failed; device stop is not confirmed."
        }
        "请在原生通话控制页逐项操作设备权限和播放；不会隐式启用媒体。" => {
            "Use the native call controls to manage device permissions and playback item by item. Media will not start implicitly."
        }
        "Android设备释放没有权威确认，媒体会话保持阻止重用。" => {
            "Android device release was not authoritatively confirmed; the media session remains blocked from reuse."
        }
        "视频流状态异常" => "Video stream state is invalid.",
        "远端视频视图未启用" => "The remote video view is not enabled.",
        "企业控制标签未通过受控句柄，未执行设备操作" => {
            "The enterprise control tag did not pass the controlled handle. No device operation was performed."
        }
        "当前平台尚无已接线的原生视频视图，不能开启远端视频" => {
            "This platform has no connected native video view; remote video cannot be enabled."
        }
        "请先明确填写并确认本次采集设备或640×360屏幕区域" => {
            "First explicitly enter and confirm the capture device or 640×360 screen area."
        }
        "请填写本次枚举并确认的AVFoundation数字索引" => {
            "Enter the AVFoundation numeric index enumerated and confirmed for this capture."
        }
        "屏幕区域必须是明确的x,y左上角，宽640高360" => {
            "The screen region must have explicit top-left x,y coordinates, width 640 and height 360."
        }
        "屏幕x坐标无效" => "Invalid screen x coordinate.",
        "屏幕y坐标无效" => "Invalid screen y coordinate.",
        "屏幕x坐标越界" => "Screen x coordinate out of bounds.",
        "屏幕y坐标越界" => "Screen y coordinate out of bounds.",
        "请填写明确X11区域，例如 :0.0+0,0；宽640高360，不是全屏或窗口选择器" => {
            "Enter an explicit X11 region, for example :0.0+0,0; 640×360, not the full screen or a window picker."
        }
        "仅支持明确的本机X11 display" => "Only explicit local X11 displays are supported.",
        "X11 display无效" => "Invalid X11 display.",
        "X11 screen无效" => "Invalid X11 screen.",
        "X11区域必须明确给出+x,y" => "The X11 region must specify +x,y.",
        "X11 x坐标无效" => "Invalid X11 x coordinate.",
        "X11 y坐标无效" => "Invalid X11 y coordinate.",
        "X11区域坐标越界" => "X11 region coordinates out of bounds.",
        "此平台的原生通话权限/采集/播放桥接尚未接通；不会打开设备" => {
            "Native call permissions, capture and playback are not connected on this platform. No devices will be opened."
        }
        "麦克风已确认开始采集。" => "Microphone capture start confirmed.",
        "麦克风已确认停止采集。" => "Microphone capture stop confirmed.",
        "对方的麦克风轨已结束。" => "The peer’s microphone track ended.",
        "摄像头已确认开始采集。" => "Camera capture start confirmed.",
        "摄像头已确认停止采集。" => "Camera capture stop confirmed.",
        "对方的摄像头轨已结束。" => "The peer’s camera track ended.",
        "屏幕共享已确认开始采集。" => "Screen sharing capture start confirmed.",
        "屏幕共享已确认停止采集。" => "Screen sharing capture stop confirmed.",
        "对方的屏幕共享轨已结束。" => "The peer’s screen sharing track ended.",
        _ => "",
    };
    if !exact.is_empty() {
        return exact.to_owned();
    }
    for (before, after, en_before, en_after) in [
        (
            "媒体关闭未获确认：",
            "。逐设备真实状态保留。",
            "Media closure is not confirmed: ",
            ". Actual per-device state is retained.",
        ),
        (
            "媒体宿主报告错误：",
            "。逐设备真实状态保留。",
            "Media host reported an error: ",
            ". Actual per-device state is retained.",
        ),
        (
            "媒体请求未入队：",
            "。已保留真实设备与播放状态。",
            "Media request was not queued: ",
            ". Actual device and playback state is retained.",
        ),
        (
            "媒体操作失败：",
            "。采集状态以权威快照为准。",
            "Media operation failed: ",
            ". Capture state follows the authoritative snapshot.",
        ),
        (
            "媒体操作失败：",
            "。采集关闭以设备确认通知为准。",
            "Media operation failed: ",
            ". Capture closure requires device confirmation.",
        ),
        (
            "远端麦克风播放操作失败：",
            "。本机采集状态未改变。",
            "Remote microphone playback failed: ",
            ". Local capture state is unchanged.",
        ),
        (
            "远端摄像头播放操作失败：",
            "。本机采集状态未改变。",
            "Remote camera playback failed: ",
            ". Local capture state is unchanged.",
        ),
        (
            "远端屏幕共享播放操作失败：",
            "。本机采集状态未改变。",
            "Remote screen sharing playback failed: ",
            ". Local capture state is unchanged.",
        ),
        (
            "远端媒体播放操作失败：",
            "。本机采集状态未改变。",
            "Remote media playback failed: ",
            ". Local capture state is unchanged.",
        ),
    ] {
        if let Some(detail) = value
            .strip_prefix(before)
            .and_then(|v| v.strip_suffix(after))
        {
            return format!(
                "{en_before}{}{en_after}",
                display_status_depth(true, detail, depth + 1)
            );
        }
    }
    if let Some(detail) = value.strip_prefix("采集进程关闭未获确认：") {
        return format!("Capture process closure not confirmed: {detail}");
    }
    if let Some(detail) = value.strip_prefix("原生视频视图错误：") {
        return format!("Native video view error: {detail}");
    }
    crate::bridge::display_error(english, value)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_capture_status_does_not_confirm_stop_or_translate_raw_detail() {
        let state = CaptureState {
            close_unconfirmed: true,
            ..CaptureState::default()
        };
        assert!(state.label_for(true).contains("may still be capturing"));
        let raw = "设备原始日志 - Fixture";
        assert_eq!(display_status(true, raw), raw);
        assert_eq!(
            display_status(
                true,
                "媒体关闭未获确认：设备原始日志 - Fixture。逐设备真实状态保留。"
            ),
            "Media closure is not confirmed: 设备原始日志 - Fixture. Actual per-device state is retained."
        );
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn old_stop_ack_cannot_clear_new_unsubmitted_or_submitted_start() {
        use call_bridge::CapturePhase;
        let mut state = CaptureState::default();
        state.requested(true);
        let unsubmitted = PendingOperation::Unsubmitted { ticket: 12 };
        assert!(!state.authoritative_operation(CapturePhase::Stopped, unsubmitted, 101, false));
        assert_eq!(state.request, Request::Start);
        assert!(state.attention());
        let submitted = unsubmitted.submitted(12, 102);
        assert!(!state.authoritative_operation(CapturePhase::Running, submitted, 101, false));
        assert!(state.active);
        assert_eq!(state.request, Request::Start);
        assert!(state.authoritative_operation(CapturePhase::Running, submitted, 102, false));
        assert_eq!(state.request, Request::None);
        assert!(state.active);
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn stale_submission_and_rejection_cannot_replace_a_newer_ticket() {
        let pending = PendingOperation::Unsubmitted { ticket: 13 };
        assert_eq!(pending.submitted(12, 102), pending);
        assert!(!pending.matches_ticket(12));
        let submitted = pending.submitted(13, 103);
        assert!(!submitted.matches_ticket(12));
        assert!(!submitted.completed_by(102, false));
        assert!(!submitted.completed_by(104, false)); // 其他调用者的较大编号也不等于本次回执。
        assert!(submitted.completed_by(103, false));
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn final_real_read_can_resolve_a_never_submitted_request_without_inventing_stop() {
        let pending = PendingOperation::Unsubmitted { ticket: 14 };
        let mut state = CaptureState::default();
        state.requested(true);
        assert!(state.authoritative_operation(
            call_bridge::CapturePhase::Stopped,
            pending,
            0,
            true
        ));
        assert_eq!(state, CaptureState::default());
        state.confirmed(true);
        assert!(state.authoritative_operation(
            call_bridge::CapturePhase::Unconfirmed,
            pending,
            0,
            true
        ));
        assert!(state.active && state.close_unconfirmed);
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn playback_rejection_replays_only_its_completed_operation() {
        assert!(!replay_source(Some((0, 0)), 0, 0, false));
        assert!(replay_source(Some((0, 0)), 0, 1, false));
        assert!(!replay_source(Some((0, 1)), 0, 1, false));
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn cancelled_queued_start_replays_unchanged_real_source_on_final_read() {
        let mut state = CaptureState::default();
        state.requested(true);
        state.failed(); // 身份失效，但命令尚未执行，平台真实revision仍为零。
        assert!(state.attention());
        assert!(!replay_source(Some((0, 0)), 0, 0, false));
        assert!(replay_source(Some((0, 0)), 0, 0, true));
        state.authoritative(call_bridge::CapturePhase::Stopped);
        assert_eq!(state, CaptureState::default());
        state.confirmed(true);
        state.authoritative(call_bridge::CapturePhase::Unconfirmed);
        assert!(state.active && state.close_unconfirmed); // final-read也不得推断关闭。
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn authoritative_source_stop_clears_only_after_real_stopped_phase() {
        use call_bridge::CapturePhase;
        let mut state = CaptureState::default();
        state.confirmed(true);
        state.requested(false);
        state.authoritative(CapturePhase::Unconfirmed);
        assert!(state.active && state.close_unconfirmed);
        state.authoritative(CapturePhase::Stopping);
        assert!(state.active && state.close_unconfirmed);
        state.authoritative(CapturePhase::Stopped);
        assert_eq!(state, CaptureState::default());
    }

    #[cfg(feature = "experimental-enterprise-media")]
    #[test]
    fn authoritative_running_preserves_a_newer_stop_request() {
        let mut state = CaptureState::default();
        state.requested(false);
        state.authoritative(call_bridge::CapturePhase::Running);
        assert!(state.active);
        assert_eq!(state.request, Request::Stop);
    }

    #[test]
    fn default_capture_state_has_no_permission_or_device_activity() {
        let state = CaptureState::default();
        assert!(!state.active);
        assert!(!state.attention());
        assert!(state.can_start());
    }
    #[test]
    fn failed_stop_keeps_active_privacy_indicator_until_real_stop() {
        let mut state = CaptureState::default();
        state.confirmed(true);
        state.requested(false);
        state.failed();
        assert!(state.active && state.close_unconfirmed && state.attention());
        assert!(!state.can_start());
        assert!(state.label().contains("关闭未获确认"));
        state.confirmed(false);
        assert_eq!(state, CaptureState::default());
    }
    #[test]
    fn failed_start_does_not_claim_device_is_closed() {
        let mut state = CaptureState::default();
        state.requested(true);
        state.failed();
        assert!(!state.active);
        assert!(state.attention());
        assert!(!state.can_start());
        assert!(state.close_unconfirmed);
    }
    #[test]
    fn unrelated_failure_does_not_invent_capture_activity() {
        let mut state = CaptureState::default();
        state.failed();
        assert_eq!(state, CaptureState::default());
    }
    #[test]
    fn queued_stop_never_claims_success() {
        let mut state = CaptureState::default();
        state.confirmed(true);
        state.requested(false);
        assert!(state.active && state.attention());
        assert!(state.label().contains("尚未确认"));
    }
    #[test]
    fn unconfirmed_session_stop_does_not_clear_capture() {
        for confirmed in [false, true] {
            let mut state = CaptureState::default();
            state.confirmed(true);
            state.session_stopped(confirmed);
            assert!(state.active && state.close_unconfirmed);
        }
    }
    #[test]
    fn reception_requests_wait_for_acknowledgement() {
        assert_eq!(reception_label(false, None, false), "关闭");
        assert_eq!(reception_label(false, Some(true), false), "允许请求待确认");
        assert_eq!(reception_label(true, Some(false), false), "关闭请求待确认");
    }
    #[test]
    fn late_start_confirmation_preserves_newer_stop_request() {
        let mut state = CaptureState::default();
        state.requested(true);
        state.requested(false);
        state.confirmed(true);
        assert_eq!(state.request, Request::Stop);
        assert!(state.active);
        state.confirmed(false);
        assert_eq!(state, CaptureState::default());
    }
    #[test]
    fn unknown_remote_state_is_not_labeled_closed() {
        assert_eq!(
            reception_label(false, None, true),
            "状态未确认，请先重试关闭"
        );
    }
    #[test]
    fn blank_screen_selection_never_implies_default_display() {
        assert_eq!(screen_scope("  "), "尚未选择共享范围，不会采集屏幕。");
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn x11_scope_discloses_the_exact_requested_area() {
        let text = screen_scope(":0.0+12,34");
        assert!(text.contains(":0.0+12,34"));
        assert!(text.contains("640×360"));
        assert!(text.contains("不是整个屏幕"));
    }
}
