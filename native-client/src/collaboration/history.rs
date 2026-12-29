//! Only acknowledged outgoing and accepted incoming rows enter the archive.
//! A crash can leave a temp file, never a partly overwritten conversation.
use super::{Direct, key};
use crate::first_screen::{Delivery, MESSAGE_LIMIT, Message};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

#[derive(Clone)]
pub(crate) struct Archive {
    pub direct: Direct,
    dir: PathBuf,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Archive {
    pub fn new(root: &Path, owner: &str, direct: Direct) -> Self {
        let scope = key(&[
            "owner/1",
            option_env!("SURREAL_CK_OIDC_ISSUER").unwrap_or_default(),
            owner,
            &direct.local,
        ]);
        let dir = root
            .join("chat")
            .join(scope)
            .join(direct.conversation.as_str());
        Self { direct, dir }
    }

    pub async fn restore(&self) -> io::Result<Vec<Message>> {
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || read_window(&dir)).await?
    }
    pub async fn save(&self, row: Message) -> io::Result<Message> {
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || persist(&dir, row)).await?
    }
}

fn read(path: &Path) -> io::Result<Message> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() > 128 * 1024 {
        return Err(invalid());
    }
    let (version, row): (u32, Message) = serde_json::from_reader(fs::File::open(path)?)?;
    if version != 1
        || row.delivery != Delivery::Sent
        || row.text.len() > 16384
        || path.file_stem().and_then(|s| s.to_str()) != Some(row.id.as_str())
    {
        return Err(invalid());
    }
    Ok(row)
}
fn read_window(dir: &Path) -> io::Result<Vec<Message>> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    let mut rows = Vec::new();
    for entry in fs::read_dir(dir)? {
        let file = entry?.path();
        if file.extension().is_some_and(|s| s == "json") {
            rows.push(read(&file)?);
            if rows.len() >= 2 * MESSAGE_LIMIT {
                trim(&mut rows);
            }
        }
    }
    trim(&mut rows);
    Ok(rows)
}
fn trim(rows: &mut Vec<Message>) {
    rows.sort_by(|a, b| a.at.cmp(&b.at).then(a.id.cmp(&b.id)));
    rows.drain(..rows.len().saturating_sub(MESSAGE_LIMIT));
}

/// Preserve the still-live pre-archive window (including failed sends). Never
/// collapse equal text; only a confirmed identity can replace its previous copy.
pub(crate) fn merge(current: &mut Vec<Message>, mut restored: Vec<Message>) {
    let ids: HashSet<_> = restored.iter().map(|m| m.id.clone()).collect();
    restored.extend(current.drain(..).filter(|m| !ids.contains(&m.id)));
    trim(&mut restored);
    *current = restored;
}

fn persist(dir: &Path, row: Message) -> io::Result<Message> {
    let id = row.id.as_str();
    if id.len() != 64
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || row.delivery != Delivery::Sent
    {
        return Err(invalid());
    }
    let path = dir.join(format!("{id}.json"));
    let mut tmp = NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, &(1, &row))?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    match tmp.persist_noclobber(&path) {
        Ok(_) => Ok(row),
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
            let previous = read(&path)?;
            if previous.mine != row.mine || previous.text != row.text {
                return Err(invalid());
            }
            Ok(previous)
        }
        Err(e) => Err(e.error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    fn message(direct: &Direct, seq: u64) -> Message {
        Message {
            id: direct.message_id(false, seq),
            mine: false,
            delivery: Delivery::Sent,
            text: "同文".into(),
            at: UNIX_EPOCH + Duration::from_secs(seq),
        }
    }
    #[test]
    fn stable_across_sides_and_distinct_across_sessions() {
        let a = Direct::new("db", "a", "b", "inv").unwrap();
        let b = Direct::new("db", "b", "a", "inv").unwrap();
        let c = Direct::new("db", "a", "b", "next").unwrap();
        assert_eq!(a.conversation, b.conversation);
        assert_eq!(a.conversation, c.conversation);
        assert_eq!(a.message_id(true, 1), b.message_id(false, 1));
        assert_ne!(a.message_id(true, 1), b.message_id(true, 1));
        assert_ne!(a.message_id(true, 1), c.message_id(true, 1));
        assert_ne!(
            a.conversation,
            Direct::new("other", "a", "b", "inv").unwrap().conversation
        );
        assert_ne!(
            a.conversation,
            Direct::new("db", "a", "c", "inv").unwrap().conversation
        );
    }
    #[tokio::test]
    async fn restart_reinvite_duplicate_replay_and_owner_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let a = Direct::new("db", "a", "b", "inv").unwrap();
        let store = Archive::new(dir.path(), "first", a.clone());
        assert!(store.restore().await.unwrap().is_empty());
        let one = message(&a, 1);
        let two = message(&a, 2);
        store.save(one.clone()).await.unwrap();
        store.save(two.clone()).await.unwrap();
        let mut replay = one.clone();
        replay.at += Duration::from_secs(10);
        assert_eq!(store.save(replay.clone()).await.unwrap(), one);
        replay.text = "different".into();
        assert!(store.save(replay).await.is_err());
        let next = Direct::new("db", "a", "b", "new").unwrap();
        let reopened = Archive::new(dir.path(), "first", next);
        assert_eq!(reopened.restore().await.unwrap(), vec![one, two]);
        assert!(
            Archive::new(dir.path(), "other", a)
                .restore()
                .await
                .unwrap()
                .is_empty()
        );
        let invalid_path = store.dir.join("unsupported.json");
        fs::write(&invalid_path, b"[2,{}]").unwrap();
        assert!(store.restore().await.is_err());
        assert_eq!(fs::read(invalid_path).unwrap(), b"[2,{}]");
    }
    #[test]
    fn upgrade_preserves_live_old_rows_and_does_not_collapse_duplicates() {
        let mut old = Vec::new();
        crate::first_screen::received(&mut old, "同文".into());
        crate::first_screen::received(&mut old, "同文".into());
        crate::first_screen::pending(&mut old, "未确认".into());
        let original = old.clone();
        let d = Direct::new("db", "a", "b", "i").unwrap();
        for _ in 0..2 {
            merge(&mut old, vec![message(&d, 1)]);
        }
        assert_eq!(old.len(), 4);
        assert_eq!(&old[1..], original);
    }
}
