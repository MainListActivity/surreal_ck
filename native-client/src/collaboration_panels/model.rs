//! Side-panel presentation only. All data and actions belong to a scoped host.
use crate::collaboration_message::model::{
    AttachmentKind, MessageId, Person, ReadPhase, ScreenScope,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelKind {
    Details,
    Files,
    History,
}

impl PanelKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Details => "会话详情",
            Self::Files => "会话文件",
            Self::History => "查找聊天记录",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub phase: ReadPhase,
    pub has_snapshot: bool,
}

impl Snapshot {
    pub fn readable(self) -> bool {
        self.phase == ReadPhase::Ready || self.has_snapshot
    }

    pub fn retryable(self) -> bool {
        matches!(self.phase, ReadPhase::Failed | ReadPhase::Offline)
    }

    pub fn status_text(self) -> Option<&'static str> {
        if self.phase == ReadPhase::Ready {
            None
        } else if self.has_snapshot {
            Some("显示上次读取的数据 · 可能不是最新")
        } else {
            Some(match self.phase {
                ReadPhase::Loading => "正在读取…",
                ReadPhase::Failed => "读取失败，请重试。",
                ReadPhase::Offline => "连接已断开，请在恢复后重试。",
                ReadPhase::Unavailable => "此功能暂不可用。",
                ReadPhase::Ready => unreachable!(),
            })
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub person: Person,
    pub job: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct AttachmentRef {
    pub message_id: MessageId,
    pub attachment_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileRow {
    pub reference: AttachmentRef,
    pub name: String,
    pub size_label: Option<String>,
    pub kind: AttachmentKind,
    pub can_open: bool,
    pub can_download: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoryRow {
    pub message_id: MessageId,
    pub sender: Person,
    pub time_label: String,
    pub body: String,
    pub file_name: Option<String>,
    pub can_locate: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PanelData {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub kind: Option<PanelKind>,
    pub details: Snapshot,
    pub files: Snapshot,
    pub history: Snapshot,
    pub pinned: Option<bool>,
    pub muted: Option<bool>,
    pub can_change_preferences: bool,
    pub member_count: Option<usize>,
    pub members: Vec<Member>,
    pub file_rows: Vec<FileRow>,
    pub history_rows: Vec<HistoryRow>,
    pub query: String,
    pub notice: Option<String>,
}

impl PanelData {
    pub fn snapshot(&self) -> Snapshot {
        match self.kind {
            Some(PanelKind::Details) => self.details,
            Some(PanelKind::Files) => self.files,
            Some(PanelKind::History) => self.history,
            None => Snapshot {
                phase: ReadPhase::Unavailable,
                has_snapshot: false,
            },
        }
    }

    pub fn valid_for(&self, scope: &ScreenScope, conversation_id: &str) -> bool {
        &self.scope == scope && self.conversation_id == conversation_id
    }

    pub fn display_members(&self) -> Vec<Member> {
        if self.details.readable() {
            self.members.clone()
        } else {
            Vec::new()
        }
    }

    pub fn display_files(&self) -> Vec<FileRow> {
        if self.files.readable() {
            self.file_rows.clone()
        } else {
            Vec::new()
        }
    }

    pub fn display_history(&self) -> Vec<HistoryRow> {
        if !self.history.readable() {
            return Vec::new();
        }
        let query = self.query.trim().to_lowercase();
        self.history_rows
            .iter()
            .filter(|m| {
                m.body.to_lowercase().contains(&query)
                    || m.file_name
                        .as_ref()
                        .is_some_and(|name| name.to_lowercase().contains(&query))
            })
            .cloned()
            .collect()
    }

    pub fn preferences_editable(&self) -> bool {
        self.details.phase == ReadPhase::Ready && self.can_change_preferences
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    Open(PanelKind),
    SetPinned(bool),
    SetMuted(bool),
    OpenMember(String),
    PreviewFile(AttachmentRef),
    DownloadFile(AttachmentRef),
    SearchHistory(String),
    LocateMessage(MessageId),
    ReadAgain(PanelKind),
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub action: Intent,
}
