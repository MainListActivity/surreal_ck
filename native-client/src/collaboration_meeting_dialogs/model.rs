//! Meeting preview data, not a permission grant or a connected media session.
use crate::collaboration_meeting::model::{Account, Scope};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Prejoin,
    MeetingPreview,
}

impl Page {
    pub const fn title(self) -> &'static str {
        match self {
            Self::Prejoin => "会前检查",
            Self::MeetingPreview => "会议预览",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreviewData {
    pub scope: Scope,
    pub account: Account,
    pub page: Page,
    pub meeting_title: String,
    /// Requested sample/display preference only; never actual device status.
    pub microphone_choice: Option<bool>,
    pub camera_choice: Option<bool>,
    pub notice: Option<String>,
}

impl PreviewData {
    pub fn valid_for(&self, scope: &Scope) -> bool {
        self.scope == *scope && self.account.id == scope.account_id
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    ChooseMicrophone(bool),
    ChooseCamera(bool),
    EnterPreview,
    LeavePreview,
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: Scope,
    pub action: Intent,
}
