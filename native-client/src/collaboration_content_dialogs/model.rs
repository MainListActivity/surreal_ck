//! Presentation-only announcement and attachment preview data.
use crate::collaboration_message::model::{AttachmentKind, MessageId, ReadPhase, ScreenScope};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileRef {
    pub message_id: MessageId,
    pub attachment_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Body {
    Announcement {
        text: String,
        can_start_review: bool,
    },
    Attachment {
        reference: FileRef,
        name: String,
        kind: AttachmentKind,
        /// An opaque reference resolved only by the owning host.
        picture: Option<String>,
        can_download: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DialogData {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub phase: ReadPhase,
    pub body: Option<Body>,
    /// Text from the owning host, never a synthesized success receipt.
    pub notice: Option<String>,
}

impl DialogData {
    pub fn valid_for(&self, scope: &ScreenScope, conversation_id: &str) -> bool {
        self.scope == *scope && self.conversation_id == conversation_id
    }

    pub fn status_text(&self) -> Option<&'static str> {
        match self.phase {
            ReadPhase::Loading => Some("正在读取，请稍候…"),
            ReadPhase::Failed => Some("读取失败，请重试。"),
            ReadPhase::Offline => Some("连接已断开，请在恢复后重试。"),
            ReadPhase::Unavailable => Some("预览暂不可用。"),
            ReadPhase::Ready if self.body.is_none() => Some("没有可预览的内容。"),
            ReadPhase::Ready => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    StartReview,
    Download(FileRef),
    ReadAgain,
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub conversation_id: String,
    pub action: Intent,
}
