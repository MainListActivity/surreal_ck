//! Meeting entry display. The authorized host owns all room, permission and media decisions.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    Live,
    Example,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Id {
    Live(String),
    Example(u32),
}

impl Id {
    fn matches(&self, source: Provenance) -> bool {
        matches!(
            (self, source),
            (Self::Live(_), Provenance::Live) | (Self::Example(_), Provenance::Example)
        )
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
    /// Authorized opaque avatar reference, never a path or arbitrary URL.
    pub picture: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryCapability {
    Available,
    Unavailable,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeEligibility {
    Unknown,
    Invalid,
    Valid,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeValidation {
    /// Binds host validation to the exact draft for which it was obtained.
    pub for_draft: String,
    pub eligibility: CodeEligibility,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenData {
    pub scope: Scope,
    pub account: Account,
    pub start_capability: EntryCapability,
    pub join_capability: EntryCapability,
    pub draft: String,
    /// Presentation editing state. A real host tracks actual input lifecycle.
    pub code_editing: bool,
    pub validation: CodeValidation,
    pub unread_total: Option<u32>,
    pub account_online: Option<bool>,
    pub notice: Option<String>,
}

impl ScreenData {
    pub fn valid_for(&self, scope: &Scope) -> bool {
        &self.scope == scope
            && self.account.id == scope.account_id
            && scope.account_id.matches(scope.provenance)
    }

    pub fn can_start(&self) -> bool {
        self.start_capability == EntryCapability::Available
    }

    pub fn can_join(&self) -> bool {
        self.join_capability == EntryCapability::Available
            && !self.draft.is_empty()
            && self.validation.for_draft == self.draft
            && self.validation.eligibility == CodeEligibility::Valid
    }

    pub fn capability_label(&self) -> Option<&'static str> {
        if self.start_capability == EntryCapability::Unknown
            || self.join_capability == EntryCapability::Unknown
        {
            Some("会议可用状态未确认，请稍后查看。")
        } else if self.start_capability == EntryCapability::Unavailable
            || self.join_capability == EntryCapability::Unavailable
        {
            Some("部分会议入口暂不可用。")
        } else {
            None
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
    ChangeCode(String),
    /// Request the normal prejoin flow, not room creation or media access.
    RequestCreatePrejoin,
    RequestJoinPrejoin {
        draft: String,
    },
    OpenProfile(Id),
    Navigate(Destination),
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: Scope,
    pub action: Intent,
}
