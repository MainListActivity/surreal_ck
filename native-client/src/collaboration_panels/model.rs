//! Side-panel presentation only. All data and actions belong to a scoped host.
use crate::collaboration_message::model::{
    AttachmentKind, MessageId, Person, Provenance, ReadPhase, ScreenScope,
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
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoryRow {
    pub message_id: MessageId,
    pub sender: Person,
    pub time_label: String,
    pub time_at: Option<std::time::SystemTime>,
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
    pub can_open_member: bool,
    pub can_open_connection_settings: bool,
    pub can_open_files: bool,
    pub pinned: Option<bool>,
    pub muted: Option<bool>,
    pub activity_writable: bool,
    pub connection_note: Option<String>,
    pub member_count: Option<usize>,
    pub members: Vec<Member>,
    pub file_rows: Vec<FileRow>,
    pub history_rows: Vec<HistoryRow>,
    /// Live rows are only authoritative results for the submitted keyword.
    pub history_search_available: bool,
    pub history_searched: bool,
    pub history_has_next: bool,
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

    pub fn status_text(&self) -> Option<&'static str> {
        if self.scope.provenance == Provenance::Live {
            if self.kind == Some(PanelKind::Files) && self.files.phase == ReadPhase::Unavailable {
                return Some("会话文件汇总暂未开通。");
            }
            if self.kind == Some(PanelKind::History) {
                if !self.history_search_available {
                    return Some("本机历史搜索暂未开通。");
                }
                if self.history.phase == ReadPhase::Loading && self.history.has_snapshot {
                    return Some("正在读取更多，已保留当前搜索结果。");
                }
            }
        }
        self.snapshot().status_text()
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
        // Do not apply the preview's local filename/text filter to live
        // results. The archive already searched the authorized conversation.
        if self.scope.provenance == Provenance::Live {
            return if self.history_searched && !self.query.trim().is_empty() {
                self.history_rows.clone()
            } else {
                Vec::new()
            };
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
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    Open(PanelKind),
    OpenMember(String),
    OpenConnectionSettings,
    Pin(bool),
    Mute(bool),
    SearchHistory(String),
    LoadMoreHistory,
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
