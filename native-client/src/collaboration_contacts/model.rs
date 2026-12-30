//! Directory presentation data. Authentication, membership and persistence belong to the host.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    Live,
    Example,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum MemberId {
    /// Opaque authoritative member identifier, never a display name.
    Live(String),
    Example(u32),
    /// The host has no authoritative local member ID yet. Never a target.
    UnresolvedAccount,
}

impl MemberId {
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
    pub account_id: MemberId,
    pub workspace_id: String,
    /// The host changes generation when leaving a workspace or a login.
    pub generation: u64,
    pub provenance: Provenance,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadPhase {
    Loading,
    Ready,
    Failed,
    Offline,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Contact {
    pub id: MemberId,
    pub name: String,
    /// Not available from every directory API. Never infer a job or role.
    pub job: Option<String>,
    pub email: Option<String>,
    pub pending: bool,
    /// An already-authorized, opaque presentation asset reference.
    pub picture: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenData {
    pub scope: Scope,
    pub account: Contact,
    pub phase: ReadPhase,
    /// Only a successful read may create a current-scope snapshot.
    pub has_snapshot: bool,
    pub contacts: Vec<Contact>,
    pub query: String,
    pub unread_total: Option<u32>,
    /// Missing authority means unknown; never infer an online account.
    pub account_online: Option<bool>,
    pub notice: Option<String>,
    pub workspace_label: Option<String>,
    pub empty_detail: Option<String>,
}

impl ScreenData {
    pub fn valid_for(&self, scope: &Scope) -> bool {
        let mut seen = std::collections::HashSet::new();
        &self.scope == scope
            && self.account.id == scope.account_id
            && (scope.account_id.matches(scope.provenance)
                || (scope.provenance == Provenance::Live
                    && scope.account_id == MemberId::UnresolvedAccount))
            && (!scope.workspace_id.is_empty() || self.contacts.is_empty())
            && self
                .contacts
                .iter()
                .all(|member| member.id.matches(scope.provenance) && seen.insert(&member.id))
    }

    pub fn visible(&self) -> Vec<Contact> {
        if self.phase != ReadPhase::Ready && !self.has_snapshot {
            return Vec::new();
        }
        let query = self.query.trim().to_lowercase();
        self.contacts
            .iter()
            .filter(|member| {
                member.name.to_lowercase().contains(&query)
                    || member
                        .email
                        .as_ref()
                        .is_some_and(|email| email.to_lowercase().contains(&query))
            })
            .cloned()
            .collect()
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
                "暂无成员"
            } else {
                "没有匹配的成员"
            }
        } else if self.has_snapshot {
            "上次读取未找到成员 · 可能不是最新"
        } else {
            match self.phase {
                ReadPhase::Loading => "正在读取通讯录…",
                ReadPhase::Failed => "未能读取通讯录，请重试。",
                ReadPhase::Offline => "网络连接已断开，请在恢复后重试。",
                ReadPhase::Unavailable => "通讯录暂不可用。",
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
    OpenProfile(MemberId),
    OpenAccount,
    Navigate(Destination),
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: Scope,
    pub action: Intent,
}
