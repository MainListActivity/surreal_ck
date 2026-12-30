//! Installation-local preference. Independent of account, key and history lifecycle.
use std::{fs, io, path::Path};

const DISMISSED: &str = ".local-chat-notice-dismissed";

pub(super) fn pending(root: &Path) -> bool {
    !fs::symlink_metadata(root.join(DISMISSED)).is_ok_and(|meta| meta.is_file())
}

pub(super) fn dismiss(root: &Path) -> io::Result<()> {
    fs::create_dir_all(root)?;
    match fs::File::create_new(root.join(DISMISSED)) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && !pending(root) => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_open_and_reopen_only_dismiss_on_close() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        assert!(pending(&root));
        assert!(pending(&root));
        assert!(!root.exists());
        dismiss(&root).unwrap();
        dismiss(&root).unwrap();
        assert!(!pending(&root));
        assert!(!root.join("chat").exists());
        assert!(pending(&dir.path().join("other")));
    }

    #[test]
    fn independent_of_existing_history_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let chat = dir.path().join("chat");
        fs::create_dir(&chat).unwrap();
        assert!(pending(dir.path()));
        dismiss(dir.path()).unwrap();
        fs::remove_dir(chat).unwrap();
        assert!(!pending(dir.path()));
    }

    #[test]
    fn invalid_marker_is_not_a_dismissal() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(DISMISSED)).unwrap();
        assert!(dismiss(dir.path()).is_err());
        assert!(pending(dir.path()));
    }
}
