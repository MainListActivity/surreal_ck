//! The index is local to the existing account and conversation directories.
//! A receipt is not a grant to open a local path or download remote content.
use super::*;
use crate::collaboration::ConversationId;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::SystemTime};
use surreal_ck_peer_transport::transfer::TransferReceipt;

type Position = (SystemTime, String);
#[derive(Clone)]
pub(crate) struct Cursor {
    filter: String,
    position: Position,
}
pub(crate) struct Query {
    pub conversation: Option<ConversationId>,
    pub text: String,
    pub before: Option<Cursor>,
    pub limit: usize,
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Row {
    pub id: String,
    pub transfer_id: String,
    pub conversation: ConversationId,
    pub peer: String,
    pub sent: bool,
    pub name: String,
    pub size: u64,
    pub at: SystemTime,
}
#[allow(dead_code)] // The file panel consumes the page in a separate PR.
pub(crate) struct Page {
    pub rows: Vec<Row>,
    pub next: Option<Cursor>,
}
fn load(path: &Path, vault: &Vault) -> io::Result<Row> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() > 16384 {
        return Err(invalid());
    }
    let mut bytes = zeroize::Zeroizing::new(fs::read(path)?);
    if !bytes.starts_with(b"JJH2") {
        return Err(invalid());
    }
    let (version, row): (u32, Row) = serde_json::from_slice(vault.open(&aad(path)?, &mut bytes)?)?;
    if version != 1 || path.file_stem().and_then(|v| v.to_str()) != Some(row.id.as_str()) {
        return Err(invalid());
    }
    Ok(row)
}
impl Archive {
    pub(crate) async fn index(&self, receipts: Vec<TransferReceipt>) -> io::Result<()> {
        if receipts.is_empty() {
            return Ok(());
        }
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let _lock = lock(&store.root)?;
            let vault = store.vault.get().ok_or_else(invalid)?;
            if store.generation.get() != Some(&fs::read(store.dir.join(".v2"))?) {
                return Err(invalid());
            }
            // Like message rows, receipt destinations can exceed MAX_PATH.
            #[cfg(windows)]
            let dir = fs::canonicalize(&store.dir)?;
            #[cfg(not(windows))]
            let dir = &store.dir;
            for r in receipts {
                let conversation = store.direct.conversation.clone();
                let id = key(&[
                    "file/1",
                    conversation.as_str(),
                    &r.id,
                    if r.sent { "sent" } else { "received" },
                ]);
                let path = dir.join(format!("{id}.file"));
                let row = Row {
                    id,
                    transfer_id: r.id,
                    conversation,
                    peer: store.direct.peer.clone(),
                    sent: r.sent,
                    name: r.name,
                    size: r.size,
                    at: r.at,
                };
                if path.try_exists()? {
                    if load(&path, vault)? != row {
                        return Err(invalid());
                    }
                } else {
                    encrypted(&path, &row, vault)?.persist_noclobber(path)?;
                }
            }
            Ok(())
        })
        .await?
    }
}

pub(crate) async fn list(
    root: PathBuf,
    owner: String,
    local: String,
    db: String,
    peers: Vec<String>,
    query: Query,
) -> io::Result<Page> {
    #[cfg(target_os = "macos")]
    let authorized = authorize(&root).await?;
    tokio::task::spawn_blocking(move || {
        let _lock = lock(&root)?;
        let chat = root.join("chat");
        let vault = if chat.try_exists()? {
            private(&chat)?;
            #[cfg(target_os = "macos")]
            if let Some((reference, vault)) = authorized {
                if fs::read(chat.join(".vault"))? != reference {
                    return Err(vault::unavailable());
                }
                return collect(&chat, &owner, &local, &db, peers, query, Some(&vault));
            }
            Some(Vault::load(&chat)?)
        } else {
            None
        };
        collect(&chat, &owner, &local, &db, peers, query, vault.as_ref())
    })
    .await?
}

fn collect(
    chat: &Path,
    owner: &str,
    local: &str,
    db: &str,
    peers: Vec<String>,
    q: Query,
    vault: Option<&Vault>,
) -> io::Result<Page> {
    if !(1..=100).contains(&q.limit) || q.text.len() > 4096 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let scope = scope(owner, local);
    let text = q.text.trim().to_lowercase();
    let filter = key(&[
        &scope,
        db,
        q.conversation.as_ref().map_or("", ConversationId::as_str),
        &text,
    ]);
    if q.before.as_ref().is_some_and(|c| c.filter != filter) {
        return Err(invalid());
    }
    let allowed: BTreeMap<_, _> = peers
        .iter()
        .filter_map(|peer| Direct::new(db, local, peer, "index").map(|d| (d.conversation, d.peer)))
        .collect();
    if q.conversation
        .as_ref()
        .is_some_and(|c| !allowed.contains_key(c))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut hits = BTreeMap::new();
    let base = chat.join(scope);
    if base.try_exists()? {
        bind_scope(chat, owner, local)?;
        let vault = vault.ok_or_else(invalid)?;
        for (cid, peer) in allowed {
            if q.conversation.as_ref().is_some_and(|c| c != &cid) {
                continue;
            }
            let dir = base.join(cid.as_str());
            if !dir.try_exists()? {
                continue;
            }
            private(&dir)?;
            for entry in fs::read_dir(dir)? {
                let path = entry?.path();
                if path.extension().is_none_or(|v| v != "file") {
                    continue;
                }
                let row = load(&path, vault)?;
                if row.conversation != cid || row.peer != peer {
                    return Err(invalid());
                }
                let pos = (row.at, row.id.clone());
                if q.before.as_ref().is_none_or(|c| pos < c.position)
                    && row.name.to_lowercase().contains(&text)
                {
                    hits.insert(pos, row);
                    if hits.len() > q.limit + 1 {
                        hits.pop_first();
                    }
                }
            }
        }
    }
    let next = if hits.len() > q.limit {
        hits.pop_first();
        Some(Cursor {
            filter,
            position: hits.first_key_value().ok_or_else(invalid)?.0.clone(),
        })
    } else {
        None
    };
    Ok(Page {
        rows: hits.into_values().rev().collect(),
        next,
    })
}

// Test-only bridge for real encrypted index UI tests. It reuses the
// already-isolated Archive fixture key; production list/Vault are unchanged.
#[cfg(test)]
impl Archive {
    pub(crate) fn isolated_ui_file_peer(&self, owner: &str, direct: Direct) -> Self {
        let mut peer = Self::new(&self.root, owner, direct);
        peer.vault = self.vault.clone();
        peer
    }

    pub(crate) fn isolated_ui_file_page(
        &self,
        owner: &str,
        local: &str,
        db: &str,
        peers: Vec<String>,
        query: Query,
    ) -> io::Result<Page> {
        collect(
            &self.root.join("chat"),
            owner,
            local,
            db,
            peers,
            query,
            self.vault.get(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn account_clear_preserves_other_accounts_and_exported_files() {
        let root = tempfile::tempdir().unwrap();
        let saved = root.path().join("export.pdf");
        fs::write(&saved, b"kept").unwrap();
        let key = Arc::new(OnceLock::new());
        assert!(key.set(Vault::fixture()).is_ok());
        let open = |owner: &str, local: &str| {
            let mut archive = Archive::new(
                root.path(),
                owner,
                Direct::new(local, local, "peer", "inv").unwrap(),
            );
            archive.vault = key.clone();
            archive
        };
        let cases = [
            ("one", "first"),
            ("one", "second"),
            ("one", "legacy"),
            ("two", "first"),
        ];
        for (owner, local) in cases {
            let store = open(owner, local);
            store.restore().await.unwrap();
            store
                .save(Message {
                    id: store.direct.message_id(false, 1),
                    mine: false,
                    delivery: Delivery::Sent,
                    text: "keep".into(),
                    at: SystemTime::now(),
                })
                .await
                .unwrap();
            store
                .index(vec![TransferReceipt {
                    id: "a".repeat(32),
                    name: "export.pdf".into(),
                    size: 4,
                    sent: false,
                    at: SystemTime::now(),
                }])
                .await
                .unwrap();
            if local == "legacy" {
                fs::remove_file(store.dir.parent().unwrap().join(".owner")).unwrap();
            }
        }
        clear(root.path(), "one", ClearTarget::Account).unwrap();
        for (owner, local) in cases {
            let store = open(owner, local);
            let expected = usize::from(owner == "two");
            let page = store
                .isolated_ui_file_page(
                    owner,
                    local,
                    local,
                    vec!["peer".into()],
                    Query {
                        conversation: None,
                        text: "pdf".into(),
                        before: None,
                        limit: 10,
                    },
                )
                .unwrap();
            assert_eq!(page.rows.len(), expected);
            assert_eq!(store.restore().await.unwrap().len(), expected);
            assert_eq!(
                store
                    .search(None, "keep".into(), None, 10)
                    .await
                    .unwrap()
                    .hits
                    .len(),
                expected
            );
        }
        assert_eq!(fs::read(saved).unwrap(), b"kept");
    }

    #[tokio::test]
    async fn confirmed_files_are_private_scoped_idempotent_and_clearable() {
        let root = tempfile::tempdir().unwrap();
        let chat = root.path().join("chat");
        let make = |peer| {
            Archive::new(
                root.path(),
                "owner",
                Direct::new("db", "a", peer, "inv").unwrap(),
            )
        };
        let a = make("b");
        let mut b = make("c");
        assert!(a.vault.set(Vault::fixture()).is_ok());
        b.vault = a.vault.clone();
        a.restore().await.unwrap();
        b.restore().await.unwrap();
        let receipt = TransferReceipt {
            id: "0".repeat(32),
            name: "测试.PDF".into(),
            size: 31,
            sent: false,
            at: SystemTime::now(),
        };
        a.index(vec![receipt.clone()]).await.unwrap();
        a.index(vec![receipt.clone()]).await.unwrap();
        b.index(vec![TransferReceipt {
            sent: true,
            ..receipt.clone()
        }])
        .await
        .unwrap();
        let query = |conversation, before| Query {
            conversation,
            text: " .pdf ".into(),
            before,
            limit: 1,
        };
        let list = |owner: &str, db: &str, query| {
            collect(
                &chat,
                owner,
                "a",
                db,
                vec!["b".into(), "c".into()],
                query,
                a.vault.get(),
            )
        };
        let first = list("owner", "db", query(None, None)).unwrap();
        let second = list("owner", "db", query(None, first.next)).unwrap();
        assert!(second.next.is_none());
        assert_ne!(first.rows[0].id, second.rows[0].id);
        assert_ne!(first.rows[0].sent, second.rows[0].sent);
        let cid = a.direct.conversation.clone();
        let only = list("owner", "db", query(Some(cid.clone()), None)).unwrap();
        assert!(only.next.is_none());
        assert_eq!(only.rows[0].peer, "b");
        assert!(!only.rows[0].sent);
        assert_eq!(a.activity().await.unwrap().unread, 0);
        assert!(
            list("owner", "other", query(None, None))
                .unwrap()
                .rows
                .is_empty()
        );
        assert!(
            list("other", "db", query(None, None))
                .unwrap()
                .rows
                .is_empty()
        );
        assert!(
            collect(
                &chat,
                "owner",
                "a",
                "db",
                vec!["c".into()],
                query(Some(cid.clone()), None),
                a.vault.get()
            )
            .is_err()
        );
        let file = a.dir.join(format!("{}.file", only.rows[0].id));
        let sealed = fs::read(&file).unwrap();
        assert!(sealed.starts_with(b"JJH2"));
        assert!(
            !sealed
                .windows(receipt.name.len())
                .any(|w| w == receipt.name.as_bytes())
        );
        fs::write(file, b"broken").unwrap();
        assert!(list("owner", "db", query(None, None)).is_err());
        clear(
            root.path(),
            "owner",
            ClearTarget::Conversation(cid, "a".into()),
        )
        .unwrap();
        assert!(a.index(vec![receipt]).await.is_err());
        assert_eq!(
            list("owner", "db", query(None, None)).unwrap().rows[0].peer,
            "c"
        );
        clear(root.path(), "owner", ClearTarget::Account).unwrap();
        assert!(
            list("owner", "db", query(None, None))
                .unwrap()
                .rows
                .is_empty()
        );
    }
}
