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

// Cargo's isolated Linux preview executables also mount the real chat
// adapter. They must never read or write the developer's preferences.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
fn preview_profile() -> Option<std::path::PathBuf> {
    use std::sync::OnceLock;
    static PROFILE: OnceLock<tempfile::TempDir> = OnceLock::new();
    let exe = std::env::current_exe().ok()?;
    let name = exe.file_stem()?.to_str()?;
    if exe.parent()?.file_name()? != "examples"
        || !name.starts_with("collaboration_")
        || !name.ends_with("_preview")
    {
        return None;
    }
    // Only the explicit bilingual first-chat example uses an isolated runtime
    // profile across two launches. The ordinary preview and real app keep
    // their existing profile and dismissal logic.
    if name == "collaboration_locale_preview"
        && std::env::args_os().any(|arg| arg == "--first-chat")
        && std::env::args_os().any(|arg| arg == "--language-from-host")
    {
        let root =
            std::env::var_os("XDG_RUNTIME_DIR").expect("isolated locale fixture runtime directory");
        return Some(std::path::PathBuf::from(root).join("jiji-locale-first-chat"));
    }
    let dir = PROFILE.get_or_init(|| {
        let dir = tempfile::tempdir().expect("isolated preview profile");
        if !std::env::args_os().any(|arg| arg == "--first-chat") {
            dismiss(dir.path()).expect("preview after closing the local history notice");
        }
        dir
    });
    Some(dir.path().to_owned())
}

fn profile() -> Option<std::path::PathBuf> {
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    if let Some(root) = preview_profile() {
        return Some(root);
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
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    if std::env::args_os().any(|arg| arg == "--first-chat")
        && std::env::args_os().any(|arg| arg == "--language-from-host")
    {
        effect(move || {
            eprintln!(
                "locale-first-chat:visible={}:failed={}",
                visible.get(),
                failed.get()
            )
        });
    }
    when(
        move || visible.get(),
        move || {
            let root = root.clone();
            crate::locale_control_probe!("locale-first-chat-banner", view())
                .flex_row()
                .items_center()
                .gap_2()
                .p_3()
                .bg(rgb(TINT))
                .child(
                    crate::locale_control_probe!(
                        "locale-first-chat-explanation",
                        text(move || {
                            if failed.get() {
                                format!(
                                    "{} {}",
                                    crate::lang::known(EXPLANATION),
                                    crate::lang::known(
                                        "无法记住关闭状态，请检查本机存储权限后重试。"
                                    )
                                )
                            } else {
                                crate::lang::known(EXPLANATION).to_owned()
                            }
                        })
                    )
                    .flex_1()
                    .min_w(px(0.))
                    .text_size(px(13.)),
                )
                .child(
                    crate::locale_control_probe!("locale-first-chat-close", button())
                        .accessibility_label(crate::lang::known_a11y("关闭本机聊天记录说明"))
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
                        .child(text(crate::lang::known_label("关闭")).text_size(px(13.))),
                )
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    static PROFILE: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);
    static PROFILE_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[component]
    fn NoticeFixture() -> impl IntoElement {
        let root = PROFILE.lock().unwrap().clone();
        view().child(banner_at(root)).child(text("聊天已打开"))
    }

    #[test]
    fn close_hides_the_notice_across_mounts() -> Result<(), String> {
        use nsh_engine::Root;
        let _serial = PROFILE_TEST.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        *PROFILE.lock().unwrap() = Some(dir.path().to_owned());
        let mount = || {
            nsh_testing::Headless::start(crate::lang::test_chinese_config(
                Root::of::<NoticeFixture>(),
            ))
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
    fn english_first_chat_dismissal_and_storage_failure_across_mounts() -> Result<(), String> {
        use nsh_engine::Root;
        let _serial = PROFILE_TEST.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // The original preference's exact marker is deliberately not writable
        // as a file; no real storage failure or user archive is touched.
        fs::create_dir(dir.path().join(DISMISSED)).unwrap();
        *PROFILE.lock().unwrap() = Some(dir.path().to_owned());
        let mount = || {
            nsh_testing::Headless::start(crate::lang::test_host_config(
                Root::of::<NoticeFixture>(),
                true,
            ))
            .map_err(|e| e.to_string())
        };
        let explanation = "Starting with this version, chat and file transfer records are encrypted on this device. Earlier records were never saved and cannot be shown. Files saved on your device are unaffected.";
        let close = "Dismiss local chat history notice";
        {
            let mut app = mount()?;
            app.set_viewport(Size::new(px(390.), px(844.)))?;
            app.wait_for(&format!("text:{explanation}"))?;
            app.press(close)?;
            app.wait_for(&format!("text:{explanation} Could not remember dismissal. Check local storage permissions and try again."))?;
            // The live accessibility action still works; `shows` is a text
            // matcher, not a proof of accessibility-label presence.
            app.press(close)?;
            app.wait_for(&format!("text:{explanation} Could not remember dismissal. Check local storage permissions and try again."))?;
            assert!(pending(dir.path()));
        }
        fs::remove_dir(dir.path().join(DISMISSED)).unwrap();
        {
            let mut app = mount()?;
            app.wait_for(&format!("text:{explanation}"))?;
            app.press(close)?;
            app.wait_for("text:聊天已打开")?;
            assert!(app.press(close).is_err());
        }
        let mut app = mount()?;
        app.wait_for("text:聊天已打开")?;
        assert!(app.press(close).is_err());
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
