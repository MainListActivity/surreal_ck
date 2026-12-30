//! File-list presentation: stable metadata only, never a path or URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    Live,
    Example,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Id {
    Live(String),
    Example(u32),
    /// No authoritative local member ID; never a file target.
    UnresolvedAccount,
}

impl Id {
    fn matches(&self, source: Provenance) -> bool {
        match (self, source) {
            (Self::Live(id), Provenance::Live) => !id.is_empty(),
            (Self::Example(_), Provenance::Example) => true,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scope {
    pub account_id: Id,
    pub workspace_id: String,
    pub generation: u64,
    pub provenance: Provenance,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub id: Id,
    pub name: String,
    /// An authorized opaque presentation reference, not a file path.
    pub picture: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct FileRef {
    pub conversation_id: Id,
    pub message_id: Id,
    pub attachment_id: Id,
}

impl FileRef {
    fn matches(&self, source: Provenance) -> bool {
        self.conversation_id.matches(source)
            && self.message_id.matches(source)
            && self.attachment_id.matches(source)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadPhase {
    Loading,
    Ready,
    Failed,
    Offline,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Image,
    Pdf,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Availability {
    Available,
    Unavailable,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileEntry {
    pub id: FileRef,
    pub conversation_name: Option<String>,
    pub file_name: String,
    pub size_label: Option<String>,
    pub kind: FileKind,
    /// A host-provided confirmed view of eligibility, not an authorization.
    pub availability: Availability,
    pub can_preview: bool,
    pub can_download: bool,
}

impl FileEntry {
    pub fn preview_enabled(&self) -> bool {
        self.availability == Availability::Available && self.can_preview
    }

    pub fn download_enabled(&self) -> bool {
        self.availability == Availability::Available && self.can_download
    }

    pub fn status_label(&self) -> Option<&'static str> {
        match self.availability {
            Availability::Available => None,
            Availability::Unavailable => Some("文件暂不可用"),
            Availability::Unknown => Some("文件状态未确认"),
        }
    }
}

/// Only the current transfer channel, never an index or a save receipt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferState {
    NoChannel,
    Unknown,
    Connected,
    Unavailable,
}

impl TransferState {
    pub fn label(self) -> &'static str {
        match self {
            Self::NoChannel => "当前尚未建立文件通道。",
            Self::Unknown => "当前文件通道状态未确认，请到消息中核对。",
            Self::Connected => "当前文件通道已连接；请到消息查看传输与实际回执。",
            Self::Unavailable => "当前工作区的团队文件通道暂不可用。",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenData {
    pub scope: Scope,
    pub account: Account,
    pub phase: ReadPhase,
    pub has_snapshot: bool,
    pub entries: Vec<FileEntry>,
    pub query: String,
    pub unread_total: Option<u32>,
    pub account_online: Option<bool>,
    pub notice: Option<String>,
    pub current_transfer: Option<TransferState>,
}

impl ScreenData {
    pub fn valid_for(&self, scope: &Scope) -> bool {
        let mut seen = std::collections::HashSet::new();
        &self.scope == scope
            && self.account.id == scope.account_id
            && (scope.account_id.matches(scope.provenance)
                || (scope.provenance == Provenance::Live
                    && scope.account_id == Id::UnresolvedAccount))
            && (!scope.workspace_id.is_empty() || self.entries.is_empty())
            && self
                .entries
                .iter()
                .all(|entry| entry.id.matches(scope.provenance) && seen.insert(&entry.id))
    }

    pub fn visible(&self) -> Vec<FileEntry> {
        if self.phase != ReadPhase::Ready && !self.has_snapshot {
            return Vec::new();
        }
        let query = self.query.trim().to_lowercase();
        self.entries
            .iter()
            .filter(|entry| entry.file_name.to_lowercase().contains(&query))
            .cloned()
            .collect()
    }

    pub fn can_search(&self) -> bool {
        self.phase == ReadPhase::Ready || self.has_snapshot
    }

    pub fn can_open(&self, target: &FileRef, download: bool) -> bool {
        self.phase == ReadPhase::Ready
            && self.entries.iter().any(|entry| {
                &entry.id == target
                    && if download {
                        entry.download_enabled()
                    } else {
                        entry.preview_enabled()
                    }
            })
    }

    pub fn has_old_data(&self) -> bool {
        self.phase != ReadPhase::Ready && self.has_snapshot
    }

    pub fn can_retry(&self) -> bool {
        matches!(self.phase, ReadPhase::Failed | ReadPhase::Offline)
    }

    pub fn empty_label(&self) -> &'static str {
        if self.phase == ReadPhase::Ready {
            if self.query.trim().is_empty() {
                "暂无文件"
            } else {
                "没有相关文件"
            }
        } else if self.has_snapshot {
            "上次读取未找到文件 · 可能不是最新"
        } else {
            match self.phase {
                ReadPhase::Loading => "正在读取文件列表…",
                ReadPhase::Failed => "未能读取文件列表，请重试。",
                ReadPhase::Offline => "网络连接已断开，请在恢复后重试。",
                ReadPhase::Unavailable => {
                    if self.scope.provenance == Provenance::Live {
                        "文件汇总暂未开通。"
                    } else {
                        "文件列表暂不可用。"
                    }
                }
                ReadPhase::Ready => unreachable!(),
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Destination {
    Messages,
    Meetings,
    Contacts,
    Files,
    Settings,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Search(String),
    ReadAgain,
    Preview(FileRef),
    Download(FileRef),
    OpenProfile(Id),
    OpenAccount,
    Navigate(Destination),
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: Scope,
    pub action: Intent,
}
