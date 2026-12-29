//! Settings presentation actions scoped to the current account/workspace mount.
use crate::collaboration_message::model::ScreenScope;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Settings,
    About,
    Diagnostics,
}

impl Page {
    pub const fn title(self) -> &'static str {
        match self {
            Self::Settings => "设置",
            Self::About => "关于吉吉协作",
            Self::Diagnostics => "开发者诊断",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    SetCompact(bool),
    SetEnterSends(bool),
    About,
    Diagnostics,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub action: Intent,
}
