//! 手动 GitHub 更新（实验预览渠道）：下载来源单选 + 独立“检查更新”按钮。
//! 版本与 SHA-256 只来自 GitHub API；第三方代理只承载安装包字节。
//! 预览版只下载并校验，安装由用户手动完成，绝不把下载成功称为升级成功。
use crate::{lang, ui};
use nsh_base::theme;
use nsh_core::prelude::*;
use surreal_ck_native_updater::github::{
    self, CheckReport, Downloaded, GithubAsset, Source, UpdateCheckError,
};

pub const LOCAL_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SOURCE_NOTE: &str = "版本号与 SHA-256 始终直接从 GitHub API（TLS）读取；第三方代理只用于下载安装包，内容必须与 GitHub 官方摘要一致才会保存，代理可能记录你的 IP。GitHub API 不可达时检查会失败，不会改信代理提供的版本或校验值。";
pub const INSTALL_MODE: &str = "安装方式：预览版仅下载并校验，需手动安装；不会自动升级。";

/// 面板的可测状态与文案。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateView {
    pub remote: Option<String>,
    pub result: String,
    result_en: String,
    pub available: Option<GithubAsset>,
}

impl Default for UpdateView {
    fn default() -> Self {
        Self {
            remote: None,
            result: "尚未检查。点击“检查更新”联网查询 GitHub Release。".into(),
            result_en: "Not checked yet. Select Check for updates to query GitHub Releases.".into(),
            available: None,
        }
    }
}

impl UpdateView {
    #[cfg(test)]
    pub fn local_line() -> String {
        Self::local_line_for(false)
    }
    fn local_line_for(english: bool) -> String {
        if english {
            format!("Installed version: {LOCAL_VERSION}")
        } else {
            format!("本地版本：{LOCAL_VERSION}")
        }
    }
    #[cfg(test)]
    pub fn remote_line(&self) -> String {
        self.remote_line_for(false)
    }
    fn remote_line_for(&self, english: bool) -> String {
        if english {
            return format!(
                "Available version: {}",
                self.remote
                    .as_deref()
                    .unwrap_or("Unknown (not checked successfully)")
            );
        }
        format!(
            "远端版本：{}",
            self.remote.as_deref().unwrap_or("未知（尚未成功检查）")
        )
    }
    pub fn checking(&mut self) {
        self.available = None;
        self.result = "正在检查 GitHub Release…".into();
        self.result_en = "Checking GitHub Releases…".into();
    }
    pub fn checked(&mut self, result: Result<CheckReport, UpdateCheckError>) {
        match result {
            Ok(report) => {
                self.remote = Some(report.remote.clone());
                self.result = report.summary();
                self.result_en = match &report.available {
                    Some(asset) => format!(
                        "New version {}{} found, ready to download and verify.",
                        asset.version,
                        if asset.prerelease {
                            " (prerelease)"
                        } else {
                            ""
                        }
                    ),
                    None => format!(
                        "You have the latest version (installed {}, available {}).",
                        report.local, report.remote
                    ),
                };
                self.available = report.available;
            }
            Err(error) => {
                self.available = None;
                self.result = format!("检查失败：{error}");
                self.result_en = format!("Check failed: {}", error_en(&error));
            }
        }
    }
    pub fn downloading(&mut self, source: Source) {
        self.result = format!("正在通过{}下载并校验 SHA-256…", source.label());
        self.result_en = format!(
            "Downloading through {} and verifying SHA-256…",
            source_en(source)
        );
    }
    pub fn downloaded(&mut self, result: Result<Downloaded, UpdateCheckError>) {
        self.result_en = match &result {
            Ok(done) => format!(
                "{}: {} (SHA-256 verified). Preview builds do not install or upgrade automatically: open the DMG, drag Jiji into Applications to replace the old version, restart, then confirm version {} in Settings.",
                if done.reused {
                    "An identical verified installer already exists"
                } else {
                    "Download complete"
                },
                done.path.display(),
                done.version
            ),
            Err(error) => format!("Download incomplete: {}", error_en(error)),
        };
        self.result = match result {
            Ok(done) => done.manual_install_notice(),
            Err(error) => format!("下载未完成：{error}"),
        };
    }
}

fn source_en(source: Source) -> &'static str {
    match source {
        Source::Github => "GitHub",
        Source::Proxy => "a third-party proxy",
    }
}
fn error_en(error: &UpdateCheckError) -> String {
    use UpdateCheckError::*;
    match error {
        ApiStatus(code) => format!("GitHub API returned HTTP {code}; unable to read release information."),
        RateLimited(code) => format!("GitHub API refused access (HTTP {code}, rate limit reached). Check again later."),
        Timeout(host) => format!("Connection to {host} timed out (no response for 60 seconds)."),
        Tls(host) => format!("The secure TLS connection to {host} failed (certificate or handshake error). Stopped without downgrading to an insecure connection."),
        Connect(host, detail) => format!("Unable to connect to {host}: {detail}."),
        UnsafeUrl => "The address is not an allowed official HTTPS host and was rejected.".into(),
        MetadataInvalid => "GitHub returned invalid release metadata.".into(),
        NoReleases => "No official release is available on GitHub yet.".into(),
        NoCompatibleAsset(version) => format!("Available version {version} has no compatible Apple Silicon installer ({}).", github::ASSET),
        DigestMissing => "GitHub did not provide the installer SHA-256 digest. The download cannot be performed safely.".into(),
        DigestInvalid => "The installer SHA-256 digest is invalid. The download cannot be performed safely.".into(),
        AssetInvalid => "The installer is not an official GitHub Release asset or its size is invalid. Rejected.".into(),
        VersionInvalid => "The release version is invalid.".into(),
        DownloadFailed(source, detail) => format!("Unable to download the installer through {}: {detail}. You can switch download sources and retry.", source_en(*source)),
        SizeMismatch => "The download size does not match GitHub’s official record. The file was not saved.".into(),
        HashMismatch => "The downloaded SHA-256 does not match GitHub’s official digest. The file was not saved.".into(),
        DestinationExists(path) => format!("A different file already exists at {}. It was not overwritten. Move or delete it and retry.", path.display()),
        NoDownloadDir => "The download folder could not be found.".into(),
        SaveFailed(detail) => format!("Unable to save the downloaded file: {}.", if detail == "后台任务中断" { "background task interrupted" } else { detail }),
    }
}

#[component]
pub fn GithubUpdatePanel() -> impl IntoElement {
    let source = signal(Source::Github);
    let busy = signal(false);
    let view_state = signal(UpdateView::default());
    view()
        .gap_3()
        .child(
            text(lang::label("软件更新", "Software update"))
                .text_size(px(16.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(move || theme().foreground),
        )
        // 版本与安装方式：三行事实信息，放在浅底信息块里与操作区分开。
        .child(
            view()
                .gap_1()
                .p_3()
                .rounded(px(8.0))
                .bg(move || theme().muted)
                .child(fact(|| UpdateView::local_line_for(lang::english())))
                .child(fact(move || view_state.get().remote_line_for(lang::english())))
                .child(fact(|| lang::copy(INSTALL_MODE, "Installation: preview builds only download and verify. Install manually; no automatic upgrade.").to_owned())),
        )
        .child(ui::reactive_section_label(lang::label("下载来源", "Download source")))
        .child(
            view()
                .flex_row()
                .gap_2()
                .child(ui::reactive_radio(
                    lang::label("GitHub", "GitHub"),
                    move || source.get() == Source::Github,
                    move || busy.get(),
                    move || source.set(Source::Github),
                ))
                .child(ui::reactive_radio(
                    lang::label("第三方代理", "Third-party proxy"),
                    move || source.get() == Source::Proxy,
                    move || busy.get(),
                    move || source.set(Source::Proxy),
                )),
        )
        .child(ui::note(|| lang::copy(SOURCE_NOTE, "Version and SHA-256 always come directly from the GitHub API over TLS. A third-party proxy only downloads installer bytes, which must match the official digest before saving. The proxy may log your IP address. If the GitHub API is unavailable, the check fails; the app will not trust proxy-provided versions or digests.").to_owned()))
        .child(
            text(move || { let view = view_state.get(); if lang::english() { view.result_en } else { view.result } })
                .test_id("update-result")
                .text_size(px(14.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || theme().foreground),
        )
        .child(
            view()
                .flex_row()
                .gap_2()
                .child(ui::reactive_action(
                    lang::label("检查更新", "Check for updates"),
                    move || busy.get(),
                    move || {
                        busy.set(true);
                        view_state.update(UpdateView::checking);
                        let (tx, rx) = async_channel::bounded(1);
                        std::thread::spawn(move || {
                            let _ = tx.send_blocking(github::check(LOCAL_VERSION));
                        });
                        spawn(async move {
                            let result = rx
                                .recv()
                                .await
                                .unwrap_or(Err(UpdateCheckError::MetadataInvalid));
                            view_state.update(|v| v.checked(result));
                            busy.set(false);
                        });
                    },
                ))
                .child(ui::reactive_action(
                    lang::label("下载并校验", "Download and verify"),
                    move || busy.get() || view_state.get().available.is_none(),
                    move || {
                        let Some(asset) = view_state.get_untracked().available else {
                            return;
                        };
                        let chosen = source.get_untracked();
                        busy.set(true);
                        view_state.update(|v| v.downloading(chosen));
                        let (tx, rx) = async_channel::bounded(1);
                        std::thread::spawn(move || {
                            let result = std::env::var_os("HOME")
                                .map(std::path::PathBuf::from)
                                .ok_or(UpdateCheckError::NoDownloadDir)
                                .and_then(|home| {
                                    github::download(&asset, chosen, &home.join("Downloads"))
                                });
                            let _ = tx.send_blocking(result);
                        });
                        spawn(async move {
                            let result = rx.recv().await.unwrap_or_else(|_| {
                                Err(UpdateCheckError::SaveFailed("后台任务中断".into()))
                            });
                            view_state.update(|v| v.downloaded(result));
                            busy.set(false);
                        });
                    },
                )),
        )
}

/// 信息块中的一行事实。
fn fact(content: impl Fn() -> String + 'static) -> impl IntoElement {
    text(content)
        .text_size(px(13.0))
        .text_color(move || theme().foreground)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate() -> GithubAsset {
        // 受控测试候选 0.1.1：用于覆盖 newer→可下载 路径，不代表已发布版本。
        GithubAsset {
            version: "0.1.1".into(),
            url: format!(
                "https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.1/{}",
                github::ASSET
            ),
            size: 4,
            sha256: "ab".repeat(32),
            prerelease: true,
        }
    }

    #[test]
    fn check_shows_local_remote_and_result() {
        let mut v = UpdateView::default();
        assert_eq!(
            UpdateView::local_line(),
            format!("本地版本：{LOCAL_VERSION}")
        );
        assert!(v.remote_line().contains("未知"));
        v.checking();
        assert!(v.result.contains("正在检查"));
        v.checked(github::check_with("0.1.0", Ok(candidate())));
        assert_eq!(v.remote_line(), "远端版本：0.1.1");
        assert!(v.result.contains("发现新版本 0.1.1"));
        assert!(v.available.is_some());
        v.checked(github::check_with("0.1.1", Ok(candidate())));
        assert!(v.available.is_none());
        assert!(
            v.result
                .contains("当前已是最新版本（本地 0.1.1，远端 0.1.1）")
        );
    }

    #[test]
    fn failures_are_specific_and_clear_the_download() {
        let mut v = UpdateView::default();
        v.checked(github::check_with("0.1.0", Ok(candidate())));
        for error in [
            UpdateCheckError::ApiStatus(500),
            UpdateCheckError::RateLimited(403),
            UpdateCheckError::Timeout("api.github.com"),
            UpdateCheckError::Tls("api.github.com"),
            UpdateCheckError::NoCompatibleAsset("0.1.1".into()),
            UpdateCheckError::DigestInvalid,
        ] {
            let expected = error.to_string();
            v.checked(Err(error));
            assert!(v.available.is_none(), "失败后不能保留可下载状态");
            assert_eq!(v.result, format!("检查失败：{expected}"));
            assert!(!v.result.contains("无法连接 GitHub 或尚无正式 Release"));
        }
    }

    #[test]
    fn download_success_is_manual_install_not_upgrade() {
        let mut v = UpdateView::default();
        v.downloading(Source::Proxy);
        assert!(v.result.contains("第三方代理"));
        v.downloaded(Ok(Downloaded {
            path: "/Users/me/Downloads/Jiji-0.1.1.dmg".into(),
            version: "0.1.1".into(),
            reused: false,
        }));
        assert!(v.result.starts_with("下载完成"));
        assert!(v.result.contains("预览版不会自动安装或升级"));
        for forbidden in ["升级成功", "已升级", "更新成功", "已更新到"] {
            assert!(!v.result.contains(forbidden), "{forbidden}");
        }
        assert!(INSTALL_MODE.contains("需手动安装"));
        v.downloaded(Err(UpdateCheckError::HashMismatch));
        assert!(v.result.contains("SHA-256 与 GitHub 官方摘要不一致"));
        v.downloaded(Err(UpdateCheckError::DestinationExists(
            "/tmp/Jiji-0.1.1.dmg".into(),
        )));
        assert!(v.result.contains("目标文件已存在"));
    }

    #[test]
    fn proxy_note_keeps_github_as_the_only_metadata_source() {
        assert!(SOURCE_NOTE.contains("始终直接从 GitHub API"));
        assert!(SOURCE_NOTE.contains("不会改信代理"));
    }
}
