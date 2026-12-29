//! Scoped directory data for member information and starting a conversation.
//! No member lookup, permission check, transport, or persistence is implemented here.
use crate::{
    collaboration_contacts::model::{
        Contact, MemberId, Provenance as ContactSource, ReadPhase, Scope,
    },
    collaboration_message::model::{Provenance, ScreenScope},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Page {
    Profile(MemberId),
    NewConversation,
}

impl Page {
    pub const fn title(&self) -> &'static str {
        match self {
            Self::Profile(_) => "成员资料",
            Self::NewConversation => "新建会话",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DialogData {
    pub scope: ScreenScope,
    pub directory_scope: Scope,
    pub phase: ReadPhase,
    pub contacts: Vec<Contact>,
    pub team_name: Option<String>,
    pub page: Page,
    pub query: String,
    pub notice: Option<String>,
}

impl DialogData {
    pub fn valid_for(&self, scope: &ScreenScope, directory: &Scope) -> bool {
        self.scope == *scope
            && self.directory_scope == *directory
            && scope.workspace_id == directory.workspace_id
            && scope.generation == directory.generation
            && matches!(
                (scope.provenance, directory.provenance),
                (Provenance::Example, ContactSource::Example)
                    | (Provenance::Live, ContactSource::Live)
            )
            && {
                let mut seen = std::collections::HashSet::new();
                self.contacts.iter().all(|person| {
                    matches!(
                        (&person.id, directory.provenance),
                        (MemberId::Example(_), ContactSource::Example)
                            | (MemberId::Live(_), ContactSource::Live)
                    ) && seen.insert(&person.id)
                })
            }
    }

    pub fn profile(&self) -> Option<&Contact> {
        if self.phase != ReadPhase::Ready {
            return None;
        }
        let Page::Profile(id) = &self.page else {
            return None;
        };
        self.contacts.iter().find(|person| &person.id == id)
    }

    pub fn is_self(&self, member: &MemberId) -> bool {
        *member == self.directory_scope.account_id
    }

    pub fn matches(&self) -> Vec<Contact> {
        if self.phase != ReadPhase::Ready || self.page != Page::NewConversation {
            return Vec::new();
        }
        let query = self.query.trim().to_lowercase();
        self.contacts
            .iter()
            .filter(|person| {
                !self.is_self(&person.id) && person.name.to_lowercase().contains(&query)
            })
            .cloned()
            .collect()
    }

    pub fn status_text(&self) -> Option<&'static str> {
        match self.phase {
            ReadPhase::Loading => Some("正在读取成员…"),
            ReadPhase::Failed => Some("读取成员失败，请重试。"),
            ReadPhase::Offline => Some("连接已断开，请在恢复后重试。"),
            ReadPhase::Unavailable => Some("成员资料暂未开通。"),
            ReadPhase::Ready
                if matches!(self.page, Page::Profile(_)) && self.profile().is_none() =>
            {
                Some("未找到可查看的成员资料。")
            }
            ReadPhase::Ready => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    Search(String),
    OpenDirect(MemberId),
    PreviewCall(MemberId),
    PersonalSettings,
    ReadAgain,
    DismissNotice,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopedIntent {
    pub scope: ScreenScope,
    pub directory_scope: Scope,
    pub action: Intent,
}
