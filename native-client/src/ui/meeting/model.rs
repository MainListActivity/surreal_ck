use nsh_core::prelude::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, PartialEq, Debug)]
pub enum UnavailableReason {
    VersionDisabled,
    SignedOut,
    NoWorkspace,
    SchemaNotMigrated,
    UnsupportedPlatform,
}

impl UnavailableReason {
    pub fn message(&self) -> &'static str {
        self.message_for(false)
    }
    pub fn message_for(&self, english: bool) -> &'static str {
        match self {
            Self::VersionDisabled => crate::lang::select(
                english,
                "此版本的会议功能即将推出。",
                "Meeting features are coming in a future version.",
            ),
            Self::SignedOut => crate::lang::select(
                english,
                "请先登录企业账号，再发起或加入会议。",
                "Sign in to your company account before starting or joining a meeting.",
            ),
            Self::NoWorkspace => crate::lang::select(
                english,
                "请先选择工作区，再发起或加入会议。",
                "Choose a workspace before starting or joining a meeting.",
            ),
            Self::SchemaNotMigrated => crate::lang::select(
                english,
                "当前工作区尚未迁移会议 schema，请联系管理员。",
                "The current workspace has not migrated the meeting schema. Contact your administrator.",
            ),
            Self::UnsupportedPlatform => crate::lang::select(
                english,
                "当前平台不支持原生会议。",
                "Native meetings are not supported on this platform.",
            ),
        }
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum Capability {
    Available,
    Unavailable { reason: UnavailableReason },
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Debug)]
pub enum Source {
    Mic,
    Camera,
    Screen,
}

impl Source {
    pub const ALL: [Self; 3] = [Self::Mic, Self::Camera, Self::Screen];
    pub fn label(self) -> &'static str {
        self.label_for(false)
    }
    pub fn label_for(self, english: bool) -> &'static str {
        match self {
            Self::Mic => crate::lang::select(english, "麦克风", "Microphone"),
            Self::Camera => crate::lang::select(english, "摄像头", "Camera"),
            Self::Screen => crate::lang::select(english, "屏幕共享", "Screen sharing"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum DeviceState {
    #[default]
    Off,
    Starting,
    On,
    Stopping,
    StopUnconfirmed,
}

impl DeviceState {
    pub fn label(self) -> &'static str {
        self.label_for(false)
    }
    pub fn label_for(self, english: bool) -> &'static str {
        match self {
            Self::Off => crate::lang::select(english, "已关闭", "Off"),
            Self::Starting => crate::lang::select(english, "启动中", "Starting"),
            Self::On => crate::lang::select(english, "已开启", "On"),
            Self::Stopping => crate::lang::select(english, "停止中", "Stopping"),
            Self::StopUnconfirmed => crate::lang::select(
                english,
                "停止未确认，请检查系统设备指示灯",
                "Stop not confirmed. Check your system device indicator.",
            ),
        }
    }
    pub fn pending(self) -> bool {
        matches!(self, Self::Starting | Self::Stopping)
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum EdgeStatus {
    Connecting,
    Direct,
    Relay,
    Failed { retryable: bool },
    Unknown,
}

impl EdgeStatus {
    pub fn label(&self) -> &'static str {
        self.label_for(false)
    }
    pub fn label_for(&self, english: bool) -> &'static str {
        match self {
            Self::Connecting => crate::lang::select(english, "连接中", "Connecting"),
            Self::Direct => crate::lang::select(english, "直连", "Direct"),
            Self::Relay => crate::lang::select(english, "中继", "Relay"),
            Self::Failed { .. } => crate::lang::select(english, "连接失败", "Connection failed"),
            Self::Unknown => crate::lang::select(english, "路径未知", "Route unknown"),
        }
    }
    pub fn can_retry(&self) -> bool {
        matches!(self, Self::Failed { retryable: true })
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum RoomState {
    Active,
    Ended,
    Expired,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NameFallback {
    Guest,
    WorkspaceMember,
}

#[derive(Clone, PartialEq, Debug)]
pub struct MemberView {
    pub member_id: String,
    pub display_name: String,
    pub name_fallback: Option<NameFallback>,
    pub join_id: String,
    pub is_host: bool,
    pub is_local: bool,
    pub mic: DeviceState,
    pub camera: DeviceState,
    pub sharing: bool,
    pub edge: EdgeStatus,
}

impl MemberView {
    pub fn display_name_for(&self, english: bool) -> &str {
        match self.name_fallback {
            Some(NameFallback::Guest) if english => "Guest",
            Some(NameFallback::WorkspaceMember) if english => "Workspace member",
            _ => &self.display_name,
        }
    }
}

#[derive(Clone, PartialEq, Debug)]
pub struct RoomSnapshot {
    pub room_id: String,
    pub room_code: String,
    pub version: u64,
    pub state: RoomState,
    pub host: String,
    pub local_join_id: Option<String>,
    pub members: Vec<MemberView>,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Invitation {
    pub room_code: String,
    pub host_name: String,
    pub invited_at: String,
    pub expires_in_seconds: Option<u64>,
}
impl Invitation {
    pub fn expiry_for(&self, english: bool) -> String {
        match self.expires_in_seconds {
            Some(seconds) if english => format!("Expires in {seconds}s"),
            _ => self.invited_at.clone(),
        }
    }
}
#[derive(Clone, PartialEq, Debug)]
pub struct Contact {
    pub member_id: String,
    pub name: String,
}

#[derive(Clone, PartialEq, Debug)]
pub enum MeetingError {
    Unavailable(UnavailableReason),
    NotFoundOrNotInvited,
    Full,
    Expired,
    SelfInvite,
    Retryable { msg: String },
}
impl MeetingError {
    pub fn message(&self) -> String {
        self.message_for(false)
    }
    pub fn message_for(&self, english: bool) -> String {
        match self {
            Self::Unavailable(reason) => reason.message_for(english).to_owned(),
            Self::NotFoundOrNotInvited => crate::lang::select(
                english,
                "无法加入会议，请检查会议号或联系邀请人。",
                "Unable to join. Check the meeting code or contact the person who invited you.",
            )
            .to_owned(),
            Self::Full => crate::lang::select(
                english,
                "会议已满员，最多支持 4 人。",
                "The meeting is full (up to 4 people).",
            )
            .to_owned(),
            Self::Expired => crate::lang::select(
                english,
                "会期已失效，请重新创建会议。",
                "The meeting has expired. Create a new meeting.",
            )
            .to_owned(),
            Self::SelfInvite => crate::lang::select(
                english,
                "无法邀请自己参加会议。",
                "You cannot invite yourself to a meeting.",
            )
            .to_owned(),
            Self::Retryable { msg } => {
                if english {
                    format!("Operation failed: {}", display_actor_message(true, msg))
                } else {
                    format!("操作失败：{msg}")
                }
            }
        }
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum MeetingCommand {
    Create,
    CreateFor {
        member_id: String,
    },
    Invite {
        room_id: String,
        member_ids: Vec<String>,
    },
    Join {
        room_code: String,
    },
    SetDevice {
        source: Source,
        on: bool,
    },
    /// 用户已明确选择当前平台提供的桌面采集源。
    StartShare,
    StopShare,
    RetryEdge {
        member_id: String,
        join_id: String,
    },
    Leave,
    End,
    DismissError,
}

#[derive(Clone, PartialEq, Debug)]
pub enum MeetingUpdate {
    Capability(Capability),
    Invitations(Vec<Invitation>),
    Contacts(Vec<Contact>),
    LocalMember(String),
    Snapshot(RoomSnapshot),
    ManagedIceUnavailable(bool),
    Device { source: Source, state: DeviceState },
    Error(MeetingError),
    Left,
    Ended { by_host: bool },
}

#[derive(Clone, PartialEq, Debug)]
pub struct MeetingView {
    pub capability: Capability,
    pub invitations: Vec<Invitation>,
    pub contacts: Vec<Contact>,
    pub local_member: Option<String>,
    pub room: Option<RoomSnapshot>,
    pub recently_ended: Vec<String>,
    pub managed_ice_unavailable: bool,
    pub devices: BTreeMap<Source, DeviceState>,
    pub error: Option<MeetingError>,
    pub notice: Option<String>,
    pub stopping: bool,
    versions: BTreeMap<String, u64>,
    retired_joins: BTreeSet<(String, String)>,
}

impl Default for MeetingView {
    fn default() -> Self {
        Self {
            capability: Capability::Unavailable {
                reason: UnavailableReason::SignedOut,
            },
            invitations: vec![],
            contacts: vec![],
            local_member: None,
            room: None,
            recently_ended: vec![],
            managed_ice_unavailable: false,
            devices: Source::ALL
                .into_iter()
                .map(|s| (s, DeviceState::Off))
                .collect(),
            error: None,
            notice: None,
            stopping: false,
            versions: BTreeMap::new(),
            retired_joins: BTreeSet::new(),
        }
    }
}

impl MeetingView {
    pub fn device(&self, source: Source) -> DeviceState {
        self.devices[&source]
    }
    pub fn active(&self) -> bool {
        !self.stopping
            && self
                .room
                .as_ref()
                .is_some_and(|r| r.state == RoomState::Active && r.local_join_id.is_some())
    }
    pub fn can_enter(&self) -> bool {
        self.capability == Capability::Available
            && self.room.is_none()
            && !self.stopping
            && !self
                .devices
                .values()
                .any(|d| matches!(d, DeviceState::Stopping | DeviceState::StopUnconfirmed))
    }
    pub fn is_host(&self) -> bool {
        self.active()
            && self.room.as_ref().is_some_and(|r| {
                r.members.iter().any(|m| {
                    m.is_local
                        && m.member_id == r.host
                        && Some(&m.join_id) == r.local_join_id.as_ref()
                })
            })
    }
    pub fn local_sharing(&self) -> bool {
        self.device(Source::Screen) == DeviceState::On
            || self
                .room
                .as_ref()
                .is_some_and(|r| r.members.iter().any(|m| m.is_local && m.sharing))
    }
    pub fn suppress_screen_playback(&self) -> bool {
        self.device(Source::Screen) != DeviceState::Off || self.local_sharing()
    }
    fn remember_ended(&mut self, code: String) {
        self.recently_ended.retain(|previous| previous != &code);
        self.recently_ended.insert(0, code);
        self.recently_ended.truncate(5);
    }
    fn stop(&mut self) {
        self.stopping = true;
        if let Some(r) = &self.room
            && let Some(join) = &r.local_join_id
        {
            self.retired_joins.insert((r.room_id.clone(), join.clone()));
        }
        for device in self.devices.values_mut() {
            if !matches!(device, DeviceState::Off | DeviceState::StopUnconfirmed) {
                *device = DeviceState::Stopping;
            }
        }
    }
    pub fn apply(&mut self, update: MeetingUpdate) {
        match update {
            MeetingUpdate::Capability(c) => {
                if c != Capability::Available {
                    self.local_member = None;
                    self.recently_ended.clear();
                    self.stop();
                    self.room = None;
                    self.managed_ice_unavailable = false;
                } else if self.room.is_none() {
                    self.stopping = false;
                }
                self.capability = c;
            }
            MeetingUpdate::Invitations(i) => self.invitations = i,
            MeetingUpdate::Contacts(c) => self.contacts = c,
            MeetingUpdate::LocalMember(id) => self.local_member = Some(id),
            MeetingUpdate::ManagedIceUnavailable(unavailable) => {
                self.managed_ice_unavailable = unavailable;
            }
            MeetingUpdate::Snapshot(r) => {
                if r.state == RoomState::Active
                    && r.local_join_id.as_ref().is_some_and(|join| {
                        self.retired_joins
                            .contains(&(r.room_id.clone(), join.clone()))
                    })
                {
                    return;
                }
                // 只丢严格更旧的快照：同版本 room.version 内边状态/设备状态会变化，
                // 用 >= 会把这些更新全部吞掉（复验时 UI 卡「连接中」的根因）。
                if self
                    .versions
                    .get(&r.room_id)
                    .is_some_and(|v| *v > r.version)
                {
                    return;
                }
                self.versions.insert(r.room_id.clone(), r.version);
                if r.state != RoomState::Active || r.local_join_id.is_none() {
                    if r.state == RoomState::Ended {
                        self.remember_ended(r.room_code.clone());
                    }
                    self.stop();
                    self.notice = Some(
                        if r.state == RoomState::Expired {
                            "会议已过期"
                        } else {
                            "会议已结束"
                        }
                        .into(),
                    );
                    self.room = None;
                    self.stopping = false;
                } else if !self.stopping {
                    self.room = Some(r);
                    self.notice = None;
                    self.error = None;
                }
            }
            MeetingUpdate::Device { source, state } => {
                if (self.stopping
                    || matches!(
                        self.device(source),
                        DeviceState::Stopping | DeviceState::StopUnconfirmed
                    ))
                    && matches!(state, DeviceState::Starting | DeviceState::On)
                {
                    return;
                }
                self.devices.insert(source, state);
            }
            MeetingUpdate::Error(e) => {
                if let MeetingError::Unavailable(reason) = &e {
                    self.capability = Capability::Unavailable {
                        reason: reason.clone(),
                    };
                }
                if matches!(e, MeetingError::Expired | MeetingError::Unavailable(_)) {
                    self.stop();
                    self.room = None;
                    self.stopping = false;
                }
                self.error = Some(e);
            }
            MeetingUpdate::Left | MeetingUpdate::Ended { .. } => {
                if matches!(update, MeetingUpdate::Ended { .. })
                    && let Some(room) = &self.room
                {
                    self.remember_ended(room.room_code.clone());
                }
                self.stop();
                self.room = None;
                self.managed_ice_unavailable = false;
                self.stopping = false;
                self.notice = Some(
                    match update {
                        MeetingUpdate::Ended { by_host: true } => "主持人已结束会议",
                        MeetingUpdate::Ended { by_host: false } => "会议已结束",
                        _ => "已离开会议",
                    }
                    .into(),
                );
            }
        }
    }
}

#[derive(Clone, Copy)]
pub struct MeetingState(pub Signal<MeetingView>);
impl Default for MeetingState {
    fn default() -> Self {
        Self::new()
    }
}
impl MeetingState {
    pub fn new() -> Self {
        Self(signal(MeetingView::default()))
    }
    pub fn get(self) -> MeetingView {
        self.0.get()
    }
    pub fn apply(self, update: MeetingUpdate) {
        let mut v = self.get();
        v.apply(update);
        self.0.set(v);
    }
    /// 必须先更新本机显示，再将命令交给 actor；actor 仍须优先禁用真实发送。
    pub fn prepare(self, command: &MeetingCommand) {
        let mut v = self.get();
        match command {
            MeetingCommand::Create
            | MeetingCommand::CreateFor { .. }
            | MeetingCommand::Join { .. } => {
                v.error = None;
            }
            MeetingCommand::Leave | MeetingCommand::End => v.stop(),
            MeetingCommand::SetDevice { source, on } => {
                if v.device(*source) == DeviceState::StopUnconfirmed {
                    return;
                }
                v.devices.insert(
                    *source,
                    if *on {
                        DeviceState::Starting
                    } else {
                        DeviceState::Stopping
                    },
                );
            }
            MeetingCommand::StopShare => {
                if v.device(Source::Screen) == DeviceState::StopUnconfirmed {
                    return;
                }
                v.devices.insert(Source::Screen, DeviceState::Stopping);
            }
            MeetingCommand::DismissError => v.error = None,
            _ => {}
        }
        self.0.set(v);
    }
}

/// Render only actual fixed meeting status/error strings; do not translate member names or arbitrary diagnostics.
pub(crate) fn display_actor_message(english: bool, value: &str) -> String {
    if !english {
        return value.to_owned();
    }
    match value {
        "会议已过期" => "Meeting expired".to_owned(),
        "会议已结束" => "Meeting ended".to_owned(),
        "主持人已结束会议" => "The host ended the meeting".to_owned(),
        "已离开会议" => "Left the meeting".to_owned(),
        "视频输出不可用" => "Video output unavailable".to_owned(),
        "边事件通道缺失" => "Connection event channel unavailable".to_owned(),
        "设备正被 1:1 通话占用" => "The device is in use by a 1:1 call".to_owned(),
        "未在会议中" => "Not in a meeting".to_owned(),
        "成员已离开" => "The member has left".to_owned(),
        _ => crate::call_ui::display_status(english, value),
    }
}

#[cfg(test)]
mod locale_tests {
    use super::*;
    #[test]
    fn english_member_fallback_does_not_translate_user_names() {
        let mut member = MemberView {
            member_id: "member:test".into(),
            display_name: "访客".into(),
            name_fallback: None,
            join_id: "join:test".into(),
            is_host: false,
            is_local: false,
            mic: DeviceState::Off,
            camera: DeviceState::Off,
            sharing: false,
            edge: EdgeStatus::Unknown,
        };
        assert_eq!(member.display_name_for(true), "访客");
        member.name_fallback = Some(NameFallback::Guest);
        assert_eq!(member.display_name_for(true), "Guest");
        assert_eq!(member.display_name_for(false), "访客");
        let invite = Invitation {
            room_code: "FIXTURE1".into(),
            host_name: "成员".into(),
            invited_at: "120 秒后过期".into(),
            expires_in_seconds: Some(120),
        };
        assert_eq!(invite.expiry_for(true), "Expires in 120s");
        assert_eq!(invite.expiry_for(false), "120 秒后过期");
        assert_eq!(invite.host_name, "成员");
        assert_eq!(EdgeStatus::Connecting.label_for(true), "Connecting");
        assert!(
            DeviceState::StopUnconfirmed
                .label_for(true)
                .contains("not confirmed")
        );
    }
}
