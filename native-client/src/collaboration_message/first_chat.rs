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

use super::{GOLD, Provenance, TINT, button};
use nsh_core::prelude::*;

const EXPLANATION: &str = "聊天和文件收发记录从这一版开始加密保存在本机。更早版本的记录没有保存，无法显示；已保存到电脑的文件不受影响。";

// Formal Linux fixtures render Live data. Give them an isolated profile
// with the same preference a real click writes, never the developer's HOME.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
static PREVIEW: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub fn preview_after_close() -> io::Result<tempfile::TempDir> {
    let dir = tempfile::tempdir()?;
    dismiss(dir.path())?;
    PREVIEW
        .set(dir.path().to_owned())
        .expect("one profile per preview process");
    Ok(dir)
}

fn profile() -> Option<std::path::PathBuf> {
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    if let Some(root) = PREVIEW.get() {
        return Some(root.clone());
    }
    crate::startup::private_data_dir()
}

pub(super) fn banner(source: Provenance) -> impl IntoElement {
    let root = (source == Provenance::Live && !cfg!(test))
        .then(profile)
        .flatten();
    banner_at(root)
}

fn banner_at(root: Option<std::path::PathBuf>) -> impl IntoElement {
    let visible = signal(root.as_deref().is_some_and(pending));
    let failed = signal(false);
    when(
        move || visible.get(),
        move || {
            let root = root.clone();
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .p_3()
                .bg(rgb(TINT))
                .child(
                    text(move || {
                        if failed.get() {
                            format!("{EXPLANATION} 无法记住关闭状态，请检查本机存储权限后重试。")
                        } else {
                            EXPLANATION.to_owned()
                        }
                    })
                    .flex_1()
                    .min_w(px(0.))
                    .text_size(px(13.)),
                )
                .child(
                    button()
                        .accessibility_label("关闭本机聊天记录说明")
                        .on_press(move || {
                            if root.as_deref().is_some_and(|path| dismiss(path).is_ok()) {
                                visible.set(false);
                            } else {
                                failed.set(true);
                            }
                        })
                        .px_2()
                        .py_1()
                        .rounded(px(8.))
                        .bg(rgb(GOLD))
                        .child(text("关闭").text_size(px(13.))),
                )
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    static PROFILE: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

    #[component]
    fn NoticeFixture() -> impl IntoElement {
        let root = PROFILE.lock().unwrap().clone();
        view().child(banner_at(root)).child(text("聊天已打开"))
    }

    #[test]
    fn close_hides_the_notice_across_mounts() -> Result<(), String> {
        use nsh_engine::{EngineConfig, Root};
        let dir = tempfile::tempdir().unwrap();
        *PROFILE.lock().unwrap() = Some(dir.path().to_owned());
        let mount = || {
            nsh_testing::Headless::start(EngineConfig::new(Root::of::<NoticeFixture>()))
                .map_err(|e| e.to_string())
        };
        {
            let mut app = mount()?;
            app.wait_for(&format!("text:{EXPLANATION}"))?;
            app.press("关闭本机聊天记录说明")?;
            app.wait_for("text:聊天已打开")?;
            assert!(!app.shows("关闭本机聊天记录说明"));
        }
        let mut app = mount()?;
        app.wait_for("text:聊天已打开")?;
        assert!(!app.shows("关闭本机聊天记录说明"));
        assert!(!pending(dir.path()));
        Ok(())
    }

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
