//! Stable identities for authenticated direct chat. No display strings or resume
//! credentials are used as keys. The local diagnostic chat has no shared identity.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct MessageId(String);
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ConversationId(String);

impl MessageId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub(crate) fn local() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(format!("local:{}", NEXT.fetch_add(1, Ordering::Relaxed)))
    }
}
impl ConversationId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    Parallel,
    Group,
    Unread,
    Pin,
    Mute,
    Search,
    FileIndex,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unavailable;
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("暂未开通")
    }
}
impl Capability {
    pub fn availability(self) -> Result<(), Unavailable> {
        match self {
            Self::Parallel | Self::Group | Self::Unread | Self::Pin | Self::Mute | Self::Search
                if cfg!(feature = "experimental-enterprise-signaling") =>
            {
                Ok(())
            }
            Self::FileIndex if cfg!(feature = "experimental-enterprise-files") => Ok(()),
            _ => Err(Unavailable),
        }
    }
}

fn key(fields: &[&str]) -> String {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Direct {
    pub conversation: ConversationId,
    pub local: String,
    pub peer: String,
    invitation: String,
}
impl Direct {
    pub fn new(database: &str, local: &str, peer: &str, invitation: &str) -> Option<Self> {
        if local == peer
            || [database, local, peer, invitation]
                .iter()
                .any(|s| s.is_empty())
        {
            return None;
        }
        let conversation = ConversationId(key(&[
            "direct/1",
            option_env!("SURREAL_CK_SURREAL_URL").unwrap_or_default(),
            option_env!("SURREAL_CK_SURREAL_NS")
                .filter(|s| !s.is_empty())
                .unwrap_or("main"),
            database,
            local.min(peer),
            local.max(peer),
        ]));
        Some(Self {
            conversation,
            local: local.into(),
            peer: peer.into(),
            invitation: invitation.into(),
        })
    }
    #[cfg(feature = "experimental-enterprise-signaling")]
    pub(crate) fn group(database: &str, local: &str, members: &[String]) -> Self {
        let mut fields = vec![
            "group/1",
            option_env!("SURREAL_CK_SURREAL_URL").unwrap_or_default(),
            option_env!("SURREAL_CK_SURREAL_NS").unwrap_or("main"),
            database,
        ];
        fields.extend(members.iter().map(String::as_str));
        let id = key(&fields);
        Self {
            conversation: ConversationId(id.clone()),
            local: local.into(),
            peer: id,
            invitation: String::new(),
        }
    }
    /// Separate version and server-created instance ID: the same nominal roster
    /// can form many groups without merging old messages or receipts.
    #[cfg(feature = "experimental-enterprise-signaling")]
    pub(crate) fn group_v2(database: &str, local: &str, room: &str) -> Option<Self> {
        if database.is_empty()
            || local.is_empty()
            || !surreal_ck_native_identity::group_control::valid_id(room)
        {
            return None;
        }
        let id = key(&[
            "group/2",
            option_env!("SURREAL_CK_SURREAL_URL").unwrap_or_default(),
            option_env!("SURREAL_CK_SURREAL_NS").unwrap_or("main"),
            database,
            room,
        ]);
        Some(Self {
            conversation: ConversationId(id.clone()),
            local: local.into(),
            peer: id,
            invitation: String::new(),
        })
    }
    #[cfg(feature = "experimental-enterprise-signaling")]
    pub(crate) fn group_message(&self, sender: &str, nonce: &str) -> MessageId {
        MessageId(key(&[
            "group-message/1",
            self.conversation.as_str(),
            sender,
            nonce,
        ]))
    }
    pub fn message_id(&self, mine: bool, sequence: u64) -> MessageId {
        let sender = if mine { &self.local } else { &self.peer };
        MessageId(key(&[
            "message/1",
            self.conversation.as_str(),
            &self.invitation,
            sender,
            &sequence.to_string(),
        ]))
    }
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(crate) mod history;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Activity {
    pub unread: u64,
    pub muted: bool,
    pub pinned: bool,
    pub latest: Option<MessageId>,
    #[serde(skip)]
    live: Option<MessageId>,
}
impl Activity {
    pub fn reminder(&self) -> Option<&MessageId> {
        self.live
            .as_ref()
            .filter(|_| !self.muted && self.unread > 0)
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    Pin(bool),
    Mute(bool),
    ReadThrough(MessageId),
}
