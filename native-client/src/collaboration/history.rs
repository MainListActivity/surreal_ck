//! Only acknowledged outgoing and accepted incoming rows enter the archive.
//! A crash can leave a temp file, never a partly overwritten conversation.
use super::{Direct, key};
use crate::first_screen::{Delivery, MESSAGE_LIMIT, Message};
use std::sync::{Arc, OnceLock};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
mod activity;
pub(crate) mod group_v2;
#[allow(dead_code)] // Consumed by the separate history panel.
pub(crate) mod search;
mod vault;
#[cfg(any(target_os = "macos", test))]
pub(crate) use vault::KeychainFailure;
use vault::Vault;
#[cfg(target_os = "macos")]
pub(crate) use vault::keychain_notice;
#[cfg(any(target_os = "macos", test))]
pub(crate) use vault::keychain_pending;
pub(crate) use vault::restore_error;
#[cfg(all(target_os = "macos", not(test)))]
pub(crate) use vault::set_keychain_locale;

#[cfg(feature = "experimental-enterprise-files")]
pub(crate) mod files;

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) enum ClearTarget {
    Conversation(super::ConversationId, String),
    Account,
}
fn scope(owner: &str, local: &str) -> String {
    key(&[
        "owner/1",
        option_env!("SURREAL_CK_OIDC_ISSUER").unwrap_or_default(),
        owner,
        local,
    ])
}
fn digest(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn private(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(dir)
    };
    #[cfg(not(unix))]
    let created = fs::create_dir(dir);
    if let Err(e) = created
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    {
        let result=vault::powershell(r#"
        $ErrorActionPreference='Stop'
        $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl=New-Object Security.AccessControl.DirectorySecurity
        $acl.SetAccessRuleProtection($true,$false)
        $acl.SetOwner($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        # An inherited PowerShell 7 module path can prevent Windows PowerShell
        # from loading Set-Acl. Apply the same protected DACL directly.
        [IO.Directory]::SetAccessControl($env:JJ_HISTORY, $acl)
        "#).env("JJ_HISTORY",dir).output()?;
        if !result.status.success() {
            return Err(vault::unavailable());
        }
    }
    Ok(())
}
fn lock(root: &Path) -> io::Result<fs::File> {
    fs::create_dir_all(root)?;
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let f = options.open(root.join(".chat-lock"))?;
    f.lock()?;
    Ok(f)
}
// Scope names in previous candidates combine the subject and local member.
// Bind a partition to its owner when we can recompute that name. Keep the
// encrypted paths and AAD unchanged. Call only while holding .chat-lock.
fn account_key(owner: &str) -> io::Result<String> {
    if owner.is_empty() {
        return Err(invalid());
    }
    Ok(key(&[
        "account/1",
        option_env!("SURREAL_CK_OIDC_ISSUER").unwrap_or_default(),
        owner,
    ]))
}
fn binding(account: &str, base: &Path) -> io::Result<String> {
    let name = base
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(invalid)?;
    Ok(key(&["binding/1", account, name]))
}
fn bind_scope(chat: &Path, owner: &str, local: &str) -> io::Result<PathBuf> {
    let account = account_key(owner)?;
    let base = chat.join(scope(owner, local));
    private(&base)?;
    let marker = base.join(".owner");
    let expected = binding(&account, &base)?;
    if marker.try_exists()? {
        if fs::read(&marker)? != expected.as_bytes() {
            return Err(invalid());
        }
    } else {
        // An untouched legacy partition cannot be attributed until the user
        // opens that workspace. Honor a previous clear before exposing rows.
        if chat.join(format!(".cleared-{account}")).try_exists()? {
            fs::remove_dir_all(&base)?;
            private(&base)?;
        }
        let mut tmp = NamedTempFile::new_in(&base)?;
        tmp.write_all(expected.as_bytes())?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(marker)?;
    }
    Ok(base)
}
fn clear_account(chat: &Path, owner: &str) -> io::Result<()> {
    let account = account_key(owner)?;
    let mut targets = Vec::new();
    for entry in fs::read_dir(chat)? {
        let entry = entry?;
        let base = entry.path();
        if !entry.file_type()?.is_dir() || !digest(&base) {
            continue;
        }
        let marker = base.join(".owner");
        if marker.try_exists()? && fs::read(marker)? == binding(&account, &base)?.as_bytes() {
            targets.push(base);
        }
    }
    let flag = chat.join(format!(".cleared-{account}"));
    if !flag.try_exists()? {
        NamedTempFile::new_in(chat)?.persist_noclobber(flag)?;
    }
    for base in targets {
        fs::remove_dir_all(base)?;
    }
    Ok(())
}
pub(crate) fn clear(root: &Path, owner: &str, target: ClearTarget) -> io::Result<()> {
    let _lock = lock(root)?;
    let chat = root.join("chat");
    if !chat.try_exists()? {
        return Ok(());
    }
    private(&chat)?;
    let path = match target {
        ClearTarget::Account => return clear_account(&chat, owner),
        ClearTarget::Conversation(id, local) => {
            let base = chat.join(scope(owner, &local));
            if !base.try_exists()? {
                return Ok(());
            }
            private(&base)?;
            if id.as_str().len() != 64 || !id.as_str().bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            base.join(id.as_str())
        }
    };
    if path.try_exists()? {
        fs::remove_dir_all(path)?
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct Archive {
    pub direct: Direct,
    dir: PathBuf,
    root: PathBuf,
    owner: String,
    vault: Arc<OnceLock<Vault>>,
    generation: Arc<OnceLock<Vec<u8>>>,
}

// Wait outside the archive lock. Cancelling a connection drops the receiver,
// so a later system response cannot start reading or migrating that history.
#[cfg(target_os = "macos")]
async fn authorize(root: &Path) -> io::Result<Option<(Vec<u8>, Vault)>> {
    let chat = root.join("chat");
    if !chat.try_exists()? {
        return Ok(None);
    }
    if !fs::symlink_metadata(&chat)?.is_dir() {
        return Err(invalid());
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("chat-keychain".into())
        .spawn(move || {
            if !send.is_closed() {
                let _ = send.send(Vault::authorize_existing(&chat));
            }
        })?;
    receive.await.map_err(|_| vault::unavailable())?
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Archive {
    pub fn new(root: &Path, owner: &str, direct: Direct) -> Self {
        let dir = root
            .join("chat")
            .join(scope(owner, &direct.local))
            .join(direct.conversation.as_str());
        Self {
            direct,
            dir,
            root: root.to_owned(),
            owner: owner.into(),
            vault: Arc::default(),
            generation: Arc::default(),
        }
    }
    // Keep one restore in flight. A slow scan after unlocking must not prompt again.
    #[cfg(target_os = "macos")]
    pub(crate) async fn restore_with_keychain_notice(
        &self,
        notify: impl FnOnce(),
    ) -> io::Result<Vec<Message>> {
        let read = self.restore();
        tokio::pin!(read);
        tokio::select! {
            biased;
            result = &mut read => result,
            _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {
                if self.vault.get().is_none() {
                    notify();
                }
                read.await
            }
        }
    }

    pub async fn restore(&self) -> io::Result<Vec<Message>> {
        self.scan(|rows: &mut Vec<Message>, row| {
            rows.push(row);
            if rows.len() >= 2 * MESSAGE_LIMIT {
                trim(rows);
            }
            Ok(())
        })
        .await
        .map(|(mut rows, _)| {
            trim(&mut rows);
            rows
        })
    }
    async fn scan<T: Default + Send + 'static>(
        &self,
        mut add: impl FnMut(&mut T, Message) -> io::Result<()> + Send + 'static,
    ) -> io::Result<(T, Vec<u8>)> {
        let store = self.clone();
        #[cfg(target_os = "macos")]
        let authorized = if store.vault.get().is_none() {
            authorize(&store.root).await?
        } else {
            None
        };
        tokio::task::spawn_blocking(move || {
            let _lock = lock(&store.root)?;
            let chat = store.root.join("chat");
            private(&chat)?;
            #[cfg(target_os = "macos")]
            if let Some((reference, vault)) = authorized {
                if fs::read(chat.join(".vault"))? != reference {
                    return Err(vault::unavailable());
                }
                let _ = store.vault.set(vault);
            }
            bind_scope(&chat, &store.owner, &store.direct.local)?;
            private(&store.dir)?;
            if store.vault.get().is_none() {
                let _ = store.vault.set(Vault::load(&chat)?);
            }
            let vault = store.vault.get().ok_or_else(invalid)?;
            let mut rows = T::default();
            visit(&store.dir, vault, |row| add(&mut rows, row))?;
            let marker = fs::read(store.dir.join(".v2"))?;
            if store.generation.get_or_init(|| marker.clone()) != &marker {
                return Err(invalid());
            }
            Ok((rows, marker))
        })
        .await?
    }
    pub async fn save(&self, row: Message) -> io::Result<Message> {
        self.record(row).await.map(|(message, _)| message)
    }
}
fn aad(path: &Path) -> io::Result<String> {
    let mut parts = path.iter().rev().take(3);
    let mut value = String::from("JJH2");
    for part in &mut parts {
        value.push('/');
        value.push_str(part.to_str().ok_or_else(invalid)?);
    }
    Ok(value)
}
fn encrypted(path: &Path, row: &impl serde::Serialize, vault: &Vault) -> io::Result<NamedTempFile> {
    let bytes = vault.seal(&aad(path)?, serde_json::to_vec(&(1, row))?)?;
    let mut tmp = NamedTempFile::new_in(path.parent().ok_or_else(invalid)?)?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}
fn read(path: &Path, vault: &Vault, legacy: bool) -> io::Result<Message> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() > 128 * 1024 {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    let mut bytes = zeroize::Zeroizing::new(fs::read(path)?);
    let plain = !bytes.starts_with(b"JJH2");
    let value = if plain && legacy {
        &bytes[..]
    } else if plain {
        return Err(invalid());
    } else {
        vault.open(&aad(path)?, &mut bytes)?
    };
    let (version, row): (u32, Message) = serde_json::from_slice(value)?;
    if version != 1
        || row.delivery != Delivery::Sent
        || row.text.len() > 16384
        || path.file_stem().and_then(|s| s.to_str()) != Some(row.id.as_str())
    {
        return Err(invalid());
    }
    if plain {
        encrypted(path, &row, vault)?.persist(path)?;
    }
    Ok(row)
}
fn visit(
    dir: &Path,
    vault: &Vault,
    mut accept: impl FnMut(Message) -> io::Result<()>,
) -> io::Result<()> {
    // Migration also renames encrypted rows over their legacy names.
    #[cfg(windows)]
    let dir = &fs::canonicalize(dir)?;
    let marker = dir.join(".v2");
    let legacy = !marker.try_exists()?;
    for entry in fs::read_dir(dir)? {
        let file = entry?.path();
        if file.extension().is_some_and(|s| s == "json") {
            accept(read(&file, vault, legacy)?)?;
        }
    }
    if legacy {
        use ring::rand::{SecureRandom, SystemRandom};
        let mut bytes = [0u8; 16];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| invalid())?;
        let mut tmp = NamedTempFile::new_in(dir)?;
        tmp.write_all(&bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(marker)?;
    }
    Ok(())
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

fn persist(dir: &Path, row: Message, vault: &Vault) -> io::Result<Message> {
    let id = row.id.as_str();
    if id.len() != 64
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || row.delivery != Delivery::Sent
    {
        return Err(invalid());
    }
    // tempfile calls MoveFileExW directly. Use the extended path of the
    // existing directory so a 260-character destination is accepted.
    #[cfg(windows)]
    let dir = &fs::canonicalize(dir)?;
    let path = dir.join(format!("{id}.json"));
    let tmp = encrypted(&path, &row, vault)?;
    match tmp.persist_noclobber(&path) {
        Ok(_) => Ok(row),
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
            let previous = read(&path, vault, false)?;
            if previous.mine != row.mine || previous.text != row.text {
                return Err(invalid());
            }
            Ok(previous)
        }
        Err(e) => Err(e.error),
    }
}

// Reuse the archive's existing test-only in-memory key for isolated UI
// integration tests. No production constructor or platform keyring is changed.
#[cfg(test)]
impl Archive {
    pub(crate) fn isolated_ui_test_archive(root: &Path, owner: &str, direct: Direct) -> Self {
        let store = Self::new(root, owner, direct);
        assert!(store.vault.set(Vault::fixture()).is_ok());
        store
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    fn fixture(root: &Path, owner: &str, direct: Direct) -> Archive {
        let store = Archive::new(root, owner, direct);
        assert!(store.vault.set(Vault::fixture()).is_ok());
        store
    }
    #[cfg(windows)]
    #[test]
    fn private_history_protects_directory_and_new_files_for_current_user() {
        let root = tempfile::tempdir().unwrap();
        let chat = root.path().join("chat");
        private(&chat).unwrap();
        fs::write(chat.join("record"), b"test").unwrap();
        private(&chat).unwrap();
        let status = vault::powershell(
            r#"
            $ErrorActionPreference='Stop'
            $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
            $dir=[IO.Directory]::GetAccessControl($env:JJ_HISTORY)
            if (!$dir.AreAccessRulesProtected) { exit 1 }
            $file=[IO.File]::GetAccessControl([IO.Path]::Combine($env:JJ_HISTORY,'record'))
            foreach ($acl in @($dir,$file)) {
                $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
                if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
                    $rules[0].AccessControlType -ne 'Allow' -or
                    $rules[0].FileSystemRights -ne 'FullControl') { exit 2 }
            }
            "#,
        )
        .env("JJ_HISTORY", &chat)
        .status()
        .unwrap();
        assert!(status.success());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn private_history_round_trips_long_message_and_receipt_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile".repeat(5));
        let direct = Direct::new("db", "a", "b", "inv").unwrap();
        let store = Archive::new(&root, "owner", direct.clone());
        store.restore().await.unwrap();
        let row = message(&direct, 1);
        let path = store.dir.join(format!("{}.json", row.id.as_str()));
        assert!(path.as_os_str().len() >= 260);
        store.save(row.clone()).await.unwrap();
        assert!(fs::read(path).unwrap().starts_with(b"JJH2"));
        #[cfg(feature = "experimental-enterprise-files")]
        {
            let receipt = surreal_ck_peer_transport::transfer::TransferReceipt {
                id: "0".repeat(32),
                name: "test.pdf".into(),
                size: 1,
                sent: false,
                at: UNIX_EPOCH,
            };
            store.index(vec![receipt.clone()]).await.unwrap();
            store.index(vec![receipt]).await.unwrap();
        }
        let reopened = Archive::new(&root, "owner", direct);
        assert_eq!(reopened.restore().await.unwrap(), vec![row]);
    }

    #[tokio::test]
    async fn migrate_protect_clear_and_reject_missing_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = Direct::new("db", "a", "b", "inv").unwrap();
        let b = Direct::new("db", "a", "c", "inv").unwrap();
        let store = fixture(dir.path(), "first", a.clone());
        let other = fixture(dir.path(), "first", b);
        let row = message(&a, 1);
        let path = store.dir.join(format!("{}.json", row.id.as_str()));
        fs::create_dir_all(&store.dir).unwrap();
        let plain = serde_json::to_vec(&(1, &row)).unwrap();
        fs::write(&path, &plain).unwrap();
        assert_eq!(store.restore().await.unwrap(), vec![row.clone()]);
        let bytes = fs::read(&path).unwrap();
        assert!(
            bytes.starts_with(b"JJH2")
                && !bytes
                    .windows(row.text.len())
                    .any(|s| s == row.text.as_bytes())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(&store.dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        assert!(Vault::load(&dir.path().join("chat")).is_err());
        assert!(
            fixture(dir.path(), "first", a.clone())
                .restore()
                .await
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::write(&path, &plain).unwrap();
        assert!(store.restore().await.is_err());
        fs::write(&path, &bytes).unwrap();
        other.restore().await.unwrap();
        other.save(message(&other.direct, 2)).await.unwrap();
        clear(
            dir.path(),
            "other",
            ClearTarget::Conversation(a.conversation.clone(), a.local.clone()),
        )
        .unwrap();
        assert!(path.exists());
        clear(
            dir.path(),
            "first",
            ClearTarget::Conversation(a.conversation, a.local),
        )
        .unwrap();
        assert!(!path.exists());
        assert!(store.save(row).await.is_err());
        assert_eq!(other.restore().await.unwrap().len(), 1);
        clear(dir.path(), "first", ClearTarget::Account).unwrap();
        assert!(!other.dir.exists());
    }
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
        let store = fixture(dir.path(), "first", a.clone());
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
        let mut reopened = Archive::new(dir.path(), "first", next);
        reopened.vault = store.vault.clone();
        assert_eq!(reopened.restore().await.unwrap(), vec![one, two]);
        assert!(
            fixture(dir.path(), "other", a)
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
    #[tokio::test]
    async fn search_beyond_window_and_page_ties_without_reading() {
        let dir = tempfile::tempdir().unwrap();
        let direct = Direct::new("db", "a", "b", "old").unwrap();
        let store = fixture(dir.path(), "subject", direct.clone());
        fs::create_dir_all(&store.dir).unwrap();
        for n in 0..=MESSAGE_LIMIT as u64 {
            let mut row = message(&direct, n);
            if n <= 1 {
                row.text = "你好 Rust".into();
                row.at = UNIX_EPOCH;
            }
            let path = store.dir.join(format!("{}.json", row.id.as_str()));
            fs::write(path, serde_json::to_vec(&(1, row)).unwrap()).unwrap();
        }
        let first = store
            .search(None, " 你好 rUst ".into(), None, 1)
            .await
            .unwrap();
        assert_eq!(first.conversation, direct.conversation);
        assert_eq!(first.hits.len(), 1);
        assert_eq!(first.hits[0].sender, "b");
        let cursor = first.next.unwrap();
        let second = store
            .search(None, "你好 rust".into(), Some(cursor.clone()), 1)
            .await
            .unwrap();
        assert!(second.next.is_none());
        assert!(first.hits[0].row.id > second.hits[0].row.id);
        assert!(!store.restore().await.unwrap().contains(&second.hits[0].row));
        assert!(
            store
                .search(None, "同文".into(), Some(cursor.clone()), 1)
                .await
                .is_err()
        );
        assert!(store.search(None, " ".into(), None, 1).await.is_err());
        assert!(store.search(None, "x".into(), None, 101).await.is_err());
        let newer = message(&direct, 9999);
        store.record(newer).await.unwrap();
        let before = store.activity().await.unwrap();
        assert_eq!(before.unread, 1);
        assert_eq!(
            store
                .search(None, "同文".into(), None, 100)
                .await
                .unwrap()
                .hits
                .len(),
            100
        );
        assert_eq!(store.activity().await.unwrap(), before);
        let other = fixture(dir.path(), "other", direct.clone());
        assert!(
            other
                .search(None, "同文".into(), None, 10)
                .await
                .unwrap()
                .hits
                .is_empty()
        );
        clear(
            dir.path(),
            "subject",
            ClearTarget::Conversation(direct.conversation.clone(), direct.local.clone()),
        )
        .unwrap();
        let fresh = fixture(dir.path(), "subject", direct);
        assert!(
            fresh
                .search(None, "你好 rust".into(), Some(cursor), 1)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn group_search_uses_only_body_and_rejects_bad_rows() {
        let dir = tempfile::tempdir().unwrap();
        let ids = vec!["a".into(), "b".into(), "c".into()];
        let d = Direct::group("db", "a", &ids);
        let store = fixture(dir.path(), "subject", d.clone());
        store.restore().await.unwrap();
        let mut row = message(&d, 1);
        row.text = serde_json::to_string(&("c", "内容.*")).unwrap();
        let id = row.id.clone();
        store.record(row).await.unwrap();
        let find = |word: &str| store.search(Some(ids.clone()), word.into(), None, 5);
        assert!(find("c").await.unwrap().hits.is_empty());
        let result = find(".*").await.unwrap();
        assert_eq!(result.hits[0].sender, "c");
        assert_eq!(result.hits[0].row.text, "内容.*");
        fs::write(store.dir.join(format!("{}.json", id.as_str())), b"broken").unwrap();
        assert!(find("absent").await.is_err());
    }
}
