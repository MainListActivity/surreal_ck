//! Encrypted local v2 group metadata and receipts. Uses exactly the original
//! account scope, vault, lock, AAD and clear operation. Never persists proof,
//! ICE credentials, SDP, online presence, or server invitation state.
use super::*;
use crate::collaboration::Activity;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use surreal_ck_native_identity::group_control::{Group, valid_id};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Meta {
    pub database: String,
    pub group: Group,
    pub last_epoch: String,
    pub recorded_at: std::time::SystemTime,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Body {
    pub sender: String,
    pub nonce: String,
    pub text: String,
    /// Immutable actual recipients at send time; never the nominal roster.
    pub targets: BTreeSet<String>,
    pub confirmed: BTreeSet<String>,
}
impl Body {
    pub(crate) fn validate(&self, meta: &Meta, local: &str, row: &Message) -> io::Result<()> {
        let participants = &meta.group.roster;
        let direct = Direct::group_v2(&meta.database, local, &meta.group.id).ok_or_else(invalid)?;
        if !valid_id(&self.nonce)
            || self.text.trim().is_empty()
            || self.text.len() > 8192
            || !participants.contains(&self.sender)
            || self.targets.is_empty()
            || self.targets.len() > 7
            || !self.confirmed.is_subset(&self.targets)
            || self
                .targets
                .iter()
                .any(|t| t == &self.sender || !participants.contains(t))
            || row.mine != (local == format!("user:{}", self.sender))
            || row.id != direct.group_message(&format!("user:{}", self.sender), &self.nonce)
            || (row.mine && self.confirmed.is_empty())
            || (!row.mine
                && (!self
                    .targets
                    .contains(local.strip_prefix("user:").ok_or_else(invalid)?)
                    || !self.confirmed.is_empty()))
        {
            return Err(invalid());
        }
        Ok(())
    }
}
fn meta_from(path: &Path, vault: &Vault) -> io::Result<Meta> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.len() > 32768 {
        return Err(invalid());
    }
    let mut raw = zeroize::Zeroizing::new(fs::read(path)?);
    if !raw.starts_with(b"JJH2") {
        return Err(invalid());
    }
    let (version, meta): (u32, Meta) = serde_json::from_slice(vault.open(&aad(path)?, &mut raw)?)?;
    if version != 1 || !valid_id(&meta.last_epoch) {
        return Err(invalid());
    }
    Ok(meta)
}
impl Archive {
    pub(crate) async fn group_meta(&self, meta: Meta) -> io::Result<()> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let _lock = lock(&store.root)?;
            let vault = store.vault.get().ok_or_else(invalid)?;
            if store.generation.get() != Some(&fs::read(store.dir.join(".v2"))?) {
                return Err(invalid());
            }
            let local = store
                .direct
                .local
                .strip_prefix("user:")
                .ok_or_else(invalid)?;
            meta.group.validate(local).map_err(|_| invalid())?;
            if !valid_id(&meta.last_epoch)
                || Direct::group_v2(&meta.database, &store.direct.local, &meta.group.id).as_ref()
                    != Some(&store.direct)
            {
                return Err(invalid());
            }
            let path = store.dir.join(".group-v2");
            if path.try_exists()? {
                let old = meta_from(&path, vault)?;
                if old.group != meta.group || old.database != meta.database {
                    return Err(invalid());
                }
            }
            encrypted(&path, &meta, vault)?.persist(path)?;
            Ok(())
        })
        .await?
    }
    pub(crate) async fn group_record(
        &self,
        meta: &Meta,
        mut row: Message,
        body: Body,
    ) -> io::Result<(Message, Activity)> {
        body.validate(meta, &self.direct.local, &row)?;
        row.text = serde_json::to_string(&body)?;
        if row.text.len() > 16384 {
            return Err(invalid());
        }
        row.delivery = Delivery::Sent;
        let (mut saved, activity) = self.record(row).await?;
        let decoded: Body = serde_json::from_str(&saved.text)?;
        decoded.validate(meta, &self.direct.local, &saved)?;
        saved.text = decoded.text;
        Ok((saved, activity))
    }
    /// Persist each newly observed actual ACK immediately. Unlike legacy
    /// rows, v2 mine rows may gain confirmation monotonically. The unchanged
    /// target set and authenticated body are checked under the original lock;
    /// an atomic replace cannot erase an earlier confirmed recipient.
    pub(crate) async fn group_ack(
        &self,
        meta: &Meta,
        mut row: Message,
        body: Body,
    ) -> io::Result<(Message, Activity)> {
        if !row.mine {
            return Err(invalid());
        }
        body.validate(meta, &self.direct.local, &row)?;
        row.text = serde_json::to_string(&body)?;
        if row.text.len() > 16384 {
            return Err(invalid());
        }
        row.delivery = Delivery::Sent;
        let store = self.clone();
        let stored_meta = meta.clone();
        let mut saved = tokio::task::spawn_blocking(move || {
            let _lock = lock(&store.root)?;
            let vault = store.vault.get().ok_or_else(invalid)?;
            if store.generation.get() != Some(&fs::read(store.dir.join(".v2"))?) {
                return Err(invalid());
            }
            #[cfg(windows)]
            let dir = fs::canonicalize(&store.dir)?;
            #[cfg(not(windows))]
            let dir = store.dir.clone();
            let path = dir.join(format!("{}.json", row.id.as_str()));
            if !path.try_exists()? {
                return persist(&dir, row, vault);
            }
            let previous = read(&path, vault, false)?;
            let old: Body = serde_json::from_str(&previous.text)?;
            old.validate(&stored_meta, &store.direct.local, &previous)?;
            if old.sender != body.sender
                || old.nonce != body.nonce
                || old.text != body.text
                || old.targets != body.targets
                || !old.confirmed.is_subset(&body.confirmed)
                || !previous.mine
                || previous.id != row.id
            {
                return Err(invalid());
            }
            if old.confirmed == body.confirmed {
                return Ok(previous);
            }
            row.at = previous.at;
            encrypted(&path, &row, vault)?.persist(path)?;
            Ok(row)
        })
        .await??;
        let decoded: Body = serde_json::from_str(&saved.text)?;
        decoded.validate(meta, &self.direct.local, &saved)?;
        saved.text = decoded.text;
        Ok((saved, self.activity().await?))
    }
    pub(crate) async fn group_restore(&self, meta: &Meta) -> io::Result<Vec<(Message, Body)>> {
        let mut records = Vec::new();
        for mut row in self.restore().await? {
            let body: Body = serde_json::from_str(&row.text)?;
            body.validate(meta, &self.direct.local, &row)?;
            row.text = body.text.clone();
            records.push((row, body));
        }
        Ok(records)
    }
}
/// Existing owner partition only; group metadata is encrypted in its own
/// conversation directory. An expired/missing server room can still be read
/// locally, but never recreates a seat or automatic join.
pub(crate) async fn catalog(
    root: &Path,
    owner: &str,
    database: &str,
    local: &str,
) -> io::Result<Vec<Meta>> {
    let root = root.to_owned();
    let owner = owner.to_owned();
    let database = database.to_owned();
    let local = local.to_owned();
    #[cfg(target_os = "macos")]
    let authorized = authorize(&root).await?;
    tokio::task::spawn_blocking(move || {
        let _lock = lock(&root)?;
        let chat = root.join("chat");
        if !chat.try_exists()? {
            return Ok(Vec::new());
        }
        private(&chat)?;
        let base = bind_scope(&chat, &owner, &local)?;
        let mut candidates = Vec::new();
        for entry in fs::read_dir(&base)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() || !digest(&entry.path()) {
                continue;
            }
            let path = entry.path().join(".group-v2");
            if path.try_exists()? {
                candidates.push(path);
            }
        }
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        #[cfg(target_os = "macos")]
        let vault = match authorized {
            Some((reference, vault)) if fs::read(chat.join(".vault"))? == reference => vault,
            Some(_) => return Err(vault::unavailable()),
            None => Vault::load(&chat)?,
        };
        #[cfg(not(target_os = "macos"))]
        let vault = Vault::load(&chat)?;
        let key = local.strip_prefix("user:").ok_or_else(invalid)?;
        let mut rows = Vec::new();
        for path in candidates {
            let meta = meta_from(&path, &vault)?;
            if meta.database != database {
                continue;
            }
            meta.group.validate(key).map_err(|_| invalid())?;
            let d = Direct::group_v2(&database, &local, &meta.group.id).ok_or_else(invalid)?;
            if path
                .parent()
                .and_then(Path::file_name)
                .and_then(|n| n.to_str())
                != Some(d.conversation.as_str())
            {
                return Err(invalid());
            }
            rows.push(meta);
        }
        rows.sort_by_key(|m| std::cmp::Reverse(m.recorded_at));
        Ok(rows)
    })
    .await?
}
#[cfg(test)]
impl Archive {
    /// Recreate the archive object with the original synthetic vault key, as a
    /// reopened OS vault would return it. No real account key is used.
    pub(crate) fn group_test_with_key(
        root: &Path,
        owner: &str,
        direct: Direct,
        seed: [u8; 32],
    ) -> Self {
        let store = Self::new(root, owner, direct);
        assert!(store.vault.set(Vault::group_fixture_key(seed)).is_ok());
        store
    }
    pub(crate) fn group_test_reopen(&self) -> Self {
        let mut fresh = Self::new(&self.root, &self.owner, self.direct.clone());
        fresh.vault = self.vault.clone();
        fresh
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn room(database: &str, id: &str) -> Meta {
        let group:Group=serde_json::from_value(serde_json::json!({"id":id.repeat(64),"name":"Test room","creator":"a","roster":["a","b","c"]})).unwrap();
        Meta {
            database: database.into(),
            group,
            last_epoch: "d".repeat(64),
            recorded_at: std::time::SystemTime::now(),
        }
    }
    #[tokio::test]
    async fn per_group_ciphertext_restart_preserves_actual_receipts_and_scope() {
        let temp = tempfile::tempdir().unwrap();
        let meta = room("ws", "a");
        let other = room("ws", "b");
        let a = Direct::group_v2("ws", "user:a", &meta.group.id).unwrap();
        let b = Direct::group_v2("ws", "user:b", &meta.group.id).unwrap();
        let c = Direct::group_v2("ws", "user:c", &meta.group.id).unwrap();
        assert_eq!(a.conversation, b.conversation);
        assert_ne!(
            a.conversation,
            Direct::group_v2("ws", "user:a", &other.group.id)
                .unwrap()
                .conversation
        );
        assert_ne!(
            a.conversation,
            Direct::group(
                "ws",
                "user:a",
                &["user:a".into(), "user:b".into(), "user:c".into()]
            )
            .conversation
        );
        let stores = [a, b, c].map(|d| Archive::isolated_ui_test_archive(temp.path(), "owner", d));
        let body = Body {
            sender: "a".into(),
            nonce: "1".repeat(64),
            text: "synthetic message".into(),
            targets: ["b".into()].into_iter().collect(),
            confirmed: ["b".into()].into_iter().collect(),
        };
        for store in &stores {
            store.restore().await.unwrap();
            store.group_meta(meta.clone()).await.unwrap();
        }
        let row = Message {
            id: stores[0].direct.group_message("user:a", &body.nonce),
            mine: true,
            text: body.text.clone(),
            delivery: Delivery::Sent,
            at: std::time::SystemTime::now(),
        };
        stores[0]
            .group_record(&meta, row.clone(), body.clone())
            .await
            .unwrap();
        let mut inbound = body.clone();
        inbound.confirmed.clear();
        let mut received = row.clone();
        received.mine = false;
        stores[1]
            .group_record(&meta, received.clone(), inbound.clone())
            .await
            .unwrap();
        assert!(
            stores[2]
                .group_record(&meta, received, inbound)
                .await
                .is_err()
        );
        for (i, store) in stores.iter().enumerate() {
            let restarted = store.group_test_reopen();
            let read = restarted.group_restore(&meta).await.unwrap();
            if i == 2 {
                assert!(read.is_empty());
                continue;
            }
            assert_eq!(read.len(), 1);
            assert_eq!(read[0].0.text, "synthetic message");
            assert_eq!(
                read[0].1.confirmed,
                if i == 0 {
                    body.confirmed.clone()
                } else {
                    BTreeSet::new()
                }
            );
            let raw = fs::read(store.dir.join(format!("{}.json", row.id.as_str()))).unwrap();
            assert!(raw.starts_with(b"JJH2"));
            assert!(
                !raw.windows(body.text.len())
                    .any(|x| x == body.text.as_bytes())
            );
        }
        clear(temp.path(), "owner", ClearTarget::Account).unwrap();
        for s in &stores {
            assert!(!s.dir.exists());
        }
    }
}
