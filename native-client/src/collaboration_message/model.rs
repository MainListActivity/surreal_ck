//! Display-only model. The host, not this module, owns authentication and transport.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    Live,
    Example,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadPhase {
    Loading,
    Ready,
    Failed,
    Offline,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum MessageId {
    /// Authoritative stable ID, including one allocated locally before confirmation.
    Stable(String),
    /// Local-only row; never an archived or peer-confirmed stable identifier.
    LocalPending(String),
    Example(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Received,
    ReceivedTransient,
    Sending,
    HandedToChannel,
    Failed,
    Unknown,
    GroupConfirmed,
    GroupUnconfirmed,
    // Only the actual connected recipients selected for this specific send.
    GroupRecipients {
        confirmed: u8,
        targets: u8,
        english: bool,
    },
    ExampleHistory,
    ExampleOnly,
}

impl Delivery {
    pub fn label(self) -> Option<String> {
        let english = matches!(self, Self::GroupRecipients { english: true, .. });
        self.label_for(english)
    }
    pub fn label_for(self, english: bool) -> Option<String> {
        if let Self::GroupRecipients {
            confirmed, targets, ..
        } = self
        {
            return Some(if english {
                format!("{confirmed}/{targets} actual recipients confirmed")
            } else {
                format!("{confirmed}/{targets} 位实际收件人确认送达")
            });
        }
        match self {
            Self::Received | Self::ExampleHistory => None,
            Self::ReceivedTransient => Some("仅本次会话"),
            Self::Sending => Some("发送中…"),
            Self::HandedToChannel => Some("已送出"),
            Self::Failed => Some("发送失败"),
            Self::Unknown => Some("结果未确认"),
            Self::GroupConfirmed => Some("全部成员已确认送达"),
            Self::GroupUnconfirmed => Some("未能确认全部送达"),
            Self::GroupRecipients { .. } => unreachable!(),
            Self::ExampleOnly => Some("示例 · 未实际发送"),
        }
        .map(|label| crate::lang::known_for(english, label).to_owned())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Person {
    pub id: String,
    pub name: String,
    /// Opaque presentation reference. A caller-provided resolver owns access.
    pub picture: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentKind {
    Image,
    Pdf,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub size_label: String,
    pub kind: AttachmentKind,
    pub picture: Option<String>,
    /// Only the owning host may fulfill an explicit open intent.
    pub can_open: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
    pub id: MessageId,
    pub sender: Person,
    /// Authority-provided conversation order; absent while unconfirmed.
    pub sequence: Option<u64>,
    /// Literal preview label; live rows retain their original instant.
    pub time_label: String,
    pub time_at: Option<std::time::SystemTime>,
    pub day_label: String,
    pub body: String,
    pub attachment: Option<Attachment>,
    pub delivery: Delivery,
    pub reactions: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConversationKind {
    Direct,
    Group,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub picture: Option<String>,
    pub kind: ConversationKind,
    pub members: Vec<Person>,
    pub member_count: Option<usize>,
    pub summary: String,
    pub time_label: String,
    pub time_at: Option<std::time::SystemTime>,
    pub unread: Option<u32>,
    pub pinned: Option<bool>,
    pub muted: Option<bool>,
    pub activity_writable: bool,
    /// The currently selected transport exposes text only, not file/media or
    /// history-query handles. Do not render unavailable action controls.
    pub text_only: bool,
    pub draft_writable: bool,
    /// Actual latest received stable ID from the local activity archive.
    pub latest_received: Option<MessageId>,
    /// An observed connection state, not workspace-wide presence.
    pub connection_note: Option<String>,
    pub announcement: Option<String>,
    pub messages: Vec<Message>,
    pub thread_phase: ReadPhase,
    pub draft: String,
    pub can_compose: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filter {
    All,
    Unread,
    Group,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenScope {
    pub provenance: Provenance,
    pub workspace_id: String,
    pub account_id: String,
    /// Fresh host generation at account/workspace mount; old callbacks are rejected.
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenData {
    /// Example IDs never share the live namespace or become authorization inputs.
    pub scope: ScreenScope,
    pub account: Person,
    pub conversations: Vec<Conversation>,
    pub selected_id: Option<String>,
    pub list_phase: ReadPhase,
    /// Parallel Hub publishes snapshots but has no list-query retry command.
    pub parallel_mode: bool,
    pub list_status: Option<String>,
    pub query: String,
    pub filter: Filter,
    pub mobile_thread: bool,
    pub expanded_composer: bool,
    pub notice: Option<String>,
}

impl ScreenData {
    pub fn selected(&self) -> Option<&Conversation> {
        self.conversations
            .iter()
            .find(|entry| Some(&entry.id) == self.selected_id.as_ref())
    }

    pub fn visible(&self) -> Vec<Conversation> {
        let query = self.query.trim().to_lowercase();
        self.conversations
            .iter()
            .filter(|entry| {
                (query.is_empty()
                    || entry.title.to_lowercase().contains(&query)
                    || entry.summary.to_lowercase().contains(&query))
                    && match self.filter {
                        Filter::All => true,
                        Filter::Unread => entry.unread.is_some_and(|count| count > 0),
                        Filter::Group => entry.kind == ConversationKind::Group,
                    }
            })
            .cloned()
            .collect()
    }

    pub fn unread_total(&self) -> Option<u32> {
        if self.list_phase != ReadPhase::Ready {
            return None;
        }
        self.conversations
            .iter()
            .try_fold(0u32, |total, entry| total.checked_add(entry.unread?))
    }

    pub fn badge_total(&self) -> Option<u32> {
        if self.scope.provenance == Provenance::Example {
            return self.unread_total();
        }
        if self.list_phase != ReadPhase::Ready {
            return None;
        }
        self.conversations.iter().try_fold(0u32, |total, entry| {
            if entry.muted == Some(true) || entry.unread == Some(0) {
                Some(total)
            } else {
                entry.muted?;
                total.checked_add(entry.unread?)
            }
        })
    }

    pub fn list_empty_label(&self) -> &'static str {
        match self.list_phase {
            ReadPhase::Loading => "正在读取会话…",
            ReadPhase::Failed if self.parallel_mode => "会话状态未确认，请检查连接设置。",
            ReadPhase::Failed => "读取失败，请重试。",
            ReadPhase::Offline => "连接已断开，等待恢复。",
            ReadPhase::Unavailable if self.scope.provenance == Provenance::Live => {
                "尚未连接会话。点击 + 连接成员或进入连接设置。"
            }
            ReadPhase::Unavailable => "会话功能尚未可用。",
            ReadPhase::Ready if !self.query.trim().is_empty() => "未找到相关消息",
            ReadPhase::Ready
                if self.filter == Filter::Unread
                    && self
                        .conversations
                        .iter()
                        .any(|entry| entry.unread.is_none()) =>
            {
                "部分未读数量尚未确认"
            }
            ReadPhase::Ready if self.filter == Filter::Group => "当前列表没有在线群聊",
            ReadPhase::Ready
                if self.scope.provenance == Provenance::Live && self.filter == Filter::Unread =>
            {
                "没有未读会话"
            }
            ReadPhase::Ready if self.scope.provenance == Provenance::Live => "当前没有已确认会话",
            ReadPhase::Ready => "没有更多会话",
        }
    }

    pub fn own_message(&self, message: &Message) -> bool {
        message.sender.id == self.account.id
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    NewConversation,
    ParallelMode,
    SearchHistory,
    Phone,
    Video,
    Details,
    Announcement,
    Emoji,
    Mention,
    Picture,
    Attach,
    Ask,
    SendMode,
    Meetings,
    Contacts,
    Files,
    Settings,
    Profile,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReadTarget {
    Conversations,
    Thread(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub action: Intent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Search(String),
    SelectFilter(Filter),
    OpenConversation(String),
    BackToList,
    ChangeDraft { conversation: String, text: String },
    SubmitDraft { conversation: String },
    RetryMessage { conversation: String, id: MessageId },
    ReadThrough { conversation: String, id: MessageId },
    ToggleComposer,
    OpenTool(Tool),
    OpenAttachment { conversation: String, id: String },
    RetryRead(ReadTarget),
    DismissNotice,
}
