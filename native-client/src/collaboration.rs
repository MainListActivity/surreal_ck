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
        Err(Unavailable)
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
