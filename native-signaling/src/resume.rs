//! In-memory continuity for a previously accepted data channel. Not a login credential.
use crate::protocol::{self, Result};
use ring::hmac;

pub struct ResumeKey(hmac::Key);
impl ResumeKey {
    pub fn random() -> Result<String> {
        protocol::random_id()
    }
    pub fn from_channel(secret: &str) -> Option<Self> {
        protocol::valid_id(secret)
            .then(|| Self(hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes())))
    }
    pub fn proof(&self, challenge: &str) -> Vec<u8> {
        hmac::sign(&self.0, format!("channel/{challenge}").as_bytes())
            .as_ref()
            .to_vec()
    }
    pub fn verify(&self, challenge: &str, tag: &[u8]) -> bool {
        hmac::verify(&self.0, format!("channel/{challenge}").as_bytes(), tag).is_ok()
    }
    pub(crate) fn nonce(&self, id: &str, generation: &str, hash: &str) -> String {
        let data = format!("resume/{id}/{generation}/{hash}");
        hmac::sign(&self.0, data.as_bytes())
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }
}

#[test]
fn previous_invitation_or_other_device_cannot_resume() {
    let make = || ResumeKey::from_channel(&ResumeKey::random().unwrap()).unwrap();
    let key = make();
    let tag = key.proof("one");
    assert!(key.verify("one", &tag));
    assert!(!key.verify("two", &tag));
    assert!(!make().verify("one", &tag));
    assert_ne!(key.nonce("a", "b", "c"), key.nonce("a", "b", "d"));
}
