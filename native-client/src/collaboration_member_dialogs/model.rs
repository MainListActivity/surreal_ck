//! Display-only views of the authenticated directory. The host rechecks identity,
//! directory freshness and the existing actor before any command is issued.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Scope {
    pub epoch: u64,
    pub generation: u64,
    pub workspace: String,
    pub local: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Person {
    pub id: String,
    pub name: String,
    pub email: String,
    pub pending: bool,
    pub admin: bool,
    pub eligible: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Profile {
    pub scope: Scope,
    pub person: Person,
    pub workspace: Option<String>,
    pub is_self: bool,
    pub can_message: bool,
    pub can_meeting: bool,
    pub hint: Option<String>,
}

#[cfg(feature = "experimental-enterprise-signaling")]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NewConversation {
    pub scope: Scope,
    pub people: Vec<Person>,
    pub query: String,
    pub failure: Option<String>,
    pub status: Option<String>,
    pub can_connect: bool,
    pub settings: bool,
    pub can_retry_directory: bool,
}

#[cfg(feature = "experimental-enterprise-signaling")]
impl NewConversation {
    pub fn matches(&self) -> Vec<Person> {
        if self.failure.is_some() || self.scope.local.is_none() {
            return Vec::new();
        }
        let keyword = self.query.trim().to_lowercase();
        self.people
            .iter()
            .filter(|person| {
                self.scope.local.as_ref() != Some(&person.id)
                    && (person.name.to_lowercase().contains(&keyword)
                        || person.email.to_lowercase().contains(&keyword))
            })
            .cloned()
            .collect()
    }

    pub fn empty_text(&self) -> Option<&'static str> {
        if self.failure.is_some() || self.scope.local.is_none() || !self.matches().is_empty() {
            None
        } else if self.query.trim().is_empty() {
            Some("暂无其他成员")
        } else {
            Some("没有匹配的成员")
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Close,
    #[cfg(feature = "experimental-enterprise-signaling")]
    Search(String),
    Invite(String),
    Meeting(String),
    Account,
    #[cfg(feature = "experimental-enterprise-signaling")]
    Connect,
    #[cfg(feature = "experimental-enterprise-signaling")]
    Relay,
    #[cfg(feature = "experimental-enterprise-signaling")]
    ConnectionSettings,
    #[cfg(feature = "experimental-enterprise-signaling")]
    RetryDirectory,
}
