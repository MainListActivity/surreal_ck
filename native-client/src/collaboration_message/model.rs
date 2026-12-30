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
    ExampleHistory,
    ExampleOnly,
}

impl Delivery {
    pub fn label(self) -> Option<&'static str> {
        match self {
            Self::Received | Self::ExampleHistory => None,
            Self::ReceivedTransient => Some("仅本次会话"),
            Self::Sending => Some("发送中…"),
            Self::HandedToChannel => Some("已送出"),
            Self::Failed => Some("发送失败"),
            Self::Unknown => Some("结果未确认"),
            Self::ExampleOnly => Some("示例 · 未实际发送"),
        }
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
    /// Presentation label supplied by the host; no timezone conversion here.
    pub time_label: String,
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
    pub unread: Option<u32>,
    pub pinned: Option<bool>,
    pub muted: Option<bool>,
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
        if self.list_phase != ReadPhase::Ready
            || self.scope.provenance == Provenance::Live && self.conversations.is_empty()
        {
            return None;
        }
        self.conversations
            .iter()
            .try_fold(0u32, |total, entry| total.checked_add(entry.unread?))
    }

    pub fn list_empty_label(&self) -> &'static str {
        match self.list_phase {
            ReadPhase::Loading => "正在读取会话…",
            ReadPhase::Failed => "读取失败，请重试。",
            ReadPhase::Offline => "连接已断开，等待恢复。",
            ReadPhase::Unavailable if self.scope.provenance == Provenance::Live => {
                "尚未连接会话。点击 + 连接成员。其他会话暂未开通。"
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
    ToggleComposer,
    OpenTool(Tool),
    OpenAttachment { conversation: String, id: String },
    RetryRead(ReadTarget),
    DismissNotice,
}
