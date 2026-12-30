//! One encrypted sidecar per conversation. All transitions hold the archive
//! lock, including recovery of a receipt interrupted between the two renames.
use super::*;
use crate::collaboration::{Activity, Change, MessageId};
use serde::{Deserialize, Serialize};

#[derive(Default, Serialize, Deserialize)]
struct State {
    activity: Activity,
    pending: Option<MessageId>,
}
fn row_path(dir: &Path, id: &MessageId) -> io::Result<PathBuf> {
    let raw = id.as_str();
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    Ok(dir.join(format!("{raw}.json")))
}
impl State {
    fn load(dir: &Path, vault: &Vault) -> io::Result<Self> {
        let path = dir.join(".activity");
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e),
            Ok(meta) if !meta.is_file() || meta.len() > 4096 => return Err(invalid()),
            _ => {}
        }
        let mut raw = zeroize::Zeroizing::new(fs::read(&path)?);
        if !raw.starts_with(b"JJH2") {
            return Err(invalid());
        }
        let (version, mut state): (u32, Self) =
            serde_json::from_slice(vault.open(&aad(&path)?, &mut raw)?)?;
        if version != 1 {
            return Err(invalid());
        }
        if let Some(id) = state.pending.take() {
            let file = row_path(dir, &id)?;
            if file.try_exists()? {
                if read(&file, vault, false)?.mine {
                    return Err(invalid());
                }
                state.received(id)?;
            }
            state.commit(dir, vault)?;
        }
        Ok(state)
    }
    fn commit(&self, dir: &Path, vault: &Vault) -> io::Result<()> {
        let path = dir.join(".activity");
        encrypted(&path, self, vault)?.persist(path)?;
        Ok(())
    }
    fn received(&mut self, id: MessageId) -> io::Result<()> {
        self.activity.unread = self.activity.unread.checked_add(1).ok_or_else(invalid)?;
        self.activity.latest = Some(id);
        Ok(())
    }
}
impl Archive {
    async fn with_activity<T: Send + 'static>(
        &self,
        run: impl FnOnce(&Path, &Vault, State) -> io::Result<T> + Send + 'static,
    ) -> io::Result<T> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let _lock = lock(&store.root)?;
            let vault = store.vault.get().ok_or_else(invalid)?;
            if store.generation.get() != Some(&fs::read(store.dir.join(".v2"))?) {
                return Err(invalid());
            }
            run(&store.dir, vault, State::load(&store.dir, vault)?)
        })
        .await?
    }
    pub(crate) async fn activity(&self) -> io::Result<Activity> {
        self.with_activity(|_, _, state| Ok(state.activity)).await
    }
    pub(crate) async fn change(&self, change: Change) -> io::Result<Activity> {
        self.with_activity(move |dir, vault, mut state| {
            let old = state.activity.clone();
            match change {
                Change::Pin(value) => state.activity.pinned = value,
                Change::Mute(value) => state.activity.muted = value,
                Change::ReadThrough(id) if state.activity.latest.as_ref() == Some(&id) => {
                    state.activity.unread = 0
                }
                Change::ReadThrough(_) => {}
            }
            if old != state.activity {
                state.commit(dir, vault)?
            }
            Ok(state.activity)
        })
        .await
    }
    pub(crate) async fn record(&self, row: Message) -> io::Result<(Message, Activity)> {
        self.with_activity(move |dir, vault, mut state| {
            let incoming = !row.mine && !row_path(dir, &row.id)?.try_exists()?;
            if incoming {
                state.pending = Some(row.id.clone());
                state.commit(dir, vault)?;
            }
            let saved = persist(dir, row, vault)?;
            if incoming {
                state.pending = None;
                state.received(saved.id.clone())?;
                state.commit(dir, vault)?;
                if !state.activity.muted {
                    state.activity.live = Some(saved.id.clone());
                }
            }
            Ok((saved, state.activity))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collaboration::Direct;
    fn setup() -> (tempfile::TempDir, Archive) {
        let root = tempfile::tempdir().unwrap();
        let a = Archive::new(
            root.path(),
            "owner",
            Direct::new("db", "a", "b", "1").unwrap(),
        );
        assert!(a.vault.set(Vault::fixture()).is_ok());
        (root, a)
    }
    fn message(a: &Archive, seq: u64, mine: bool) -> Message {
        Message {
            id: a.direct.message_id(mine, seq),
            mine,
            text: "相同内容".into(),
            delivery: Delivery::Sent,
            at: std::time::SystemTime::now(),
        }
    }
    #[tokio::test]
    async fn upgrade_duplicate_replay_and_stale_read() {
        let (_root, a) = setup();
        a.restore().await.unwrap();
        let v = a.vault.get().unwrap();
        let old = persist(&a.dir, message(&a, 1, false), v).unwrap();
        assert_eq!(a.record(old).await.unwrap().1.unread, 0);
        let (first, s) = a.record(message(&a, 2, false)).await.unwrap();
        assert_eq!(s.reminder(), Some(&first.id));
        let replay = a.record(first.clone()).await.unwrap().1;
        assert_eq!(replay.unread, 1);
        assert!(replay.reminder().is_none());
        a.change(Change::Pin(true)).await.unwrap();
        a.change(Change::Mute(true)).await.unwrap();
        let (last, s) = a.record(message(&a, 3, false)).await.unwrap();
        assert!(s.reminder().is_none() && s.pinned && s.muted);
        assert_eq!(a.record(message(&a, 1, true)).await.unwrap().1.unread, 2);
        assert_eq!(
            a.change(Change::ReadThrough(first.id))
                .await
                .unwrap()
                .unread,
            2
        );
        let mut reopened = Archive::new(&a.root, "owner", a.direct.clone());
        reopened.vault = a.vault.clone();
        reopened.restore().await.unwrap();
        assert_eq!(reopened.activity().await.unwrap(), s);
        assert_eq!(
            reopened
                .change(Change::ReadThrough(last.id.clone()))
                .await
                .unwrap()
                .unread,
            0
        );
        assert_eq!(
            a.change(Change::ReadThrough(last.id)).await.unwrap().unread,
            0
        );
        let bytes = fs::read(a.dir.join(".activity")).unwrap();
        assert!(bytes.starts_with(b"JJH2") && !bytes.windows(6).any(|b| b == b"pinned"));
        fs::write(a.dir.join(".activity"), b"invalid").unwrap();
        assert!(a.change(Change::Mute(false)).await.is_err());
    }
    #[tokio::test]
    async fn interrupted_arrival_counts_only_committed_files_once() {
        let (_root, a) = setup();
        a.restore().await.unwrap();
        let v = a.vault.get().unwrap();
        let m = message(&a, 3, false);
        let pending = State {
            pending: Some(m.id.clone()),
            ..State::default()
        };
        pending.commit(&a.dir, v).unwrap();
        assert_eq!(a.activity().await.unwrap().unread, 0);
        pending.commit(&a.dir, v).unwrap();
        persist(&a.dir, m.clone(), v).unwrap();
        assert_eq!(a.activity().await.unwrap().unread, 1);
        assert_eq!(a.record(m).await.unwrap().1.unread, 1);
        clear(
            &a.root,
            "owner",
            ClearTarget::Conversation(a.direct.conversation.clone(), a.direct.local.clone()),
        )
        .unwrap();
        assert!(a.change(Change::Pin(true)).await.is_err());
    }
}
