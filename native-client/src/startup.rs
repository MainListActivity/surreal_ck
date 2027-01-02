//! 启动只读取编译时固化的公开更新信任配置；不接受网络或环境变量覆盖。
mod diagnostic;

pub use diagnostic::{Diagnostic, Text};
use std::path::PathBuf;
use surreal_ck_native_updater::runtime::{self, Progress, StartupOutcome};

pub enum Event {
    Progress(Text),
    Blocked(Diagnostic),
    Ready,
}

pub fn start(data_dir: Option<PathBuf>) -> async_channel::Receiver<Event> {
    let (tx, rx) = async_channel::bounded(16);
    let _ = std::thread::Builder::new()
        .name("startup-update".into())
        .spawn(move || {
            let terminal = check(data_dir, &tx);
            let _ = tx.send_blocking(terminal);
        });
    rx
}

fn check(data_dir: Option<PathBuf>, tx: &async_channel::Sender<Event>) -> Event {
    let Some(raw) = option_env!("SURREAL_UPDATE_CONFIG_JSON") else {
        return Event::Blocked(Diagnostic::NOT_CONFIGURED);
    };
    let Some(dir) = data_dir else {
        return Event::Blocked(Diagnostic::new(
            Text::new(
                "无法访问应用私有目录。",
                "Unable to access the app’s private folder.",
            ),
            Text::new(
                "请检查本机用户目录的读写权限，再重新检查更新。",
                "Check read/write access to your local user folder, then check for updates again.",
            ),
        ));
    };
    let result = (|| {
        let config = runtime::load_embedded_config(
            Some(raw),
            dir.join("update-state"),
            dir.join("versions"),
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
        )?;
        if config.trust.app_id != "top.maplayer.collaboration" {
            return Err(runtime::RuntimeError::InvalidState);
        }
        run_config(&config, |progress| {
            let text = match progress {
                Progress::Checking => {
                    Text::new("正在验证最新版本…", "Verifying the latest version…")
                }
                Progress::Downloading => {
                    Text::new("正在下载必需更新…", "Downloading the required update…")
                }
                Progress::Verifying => Text::new("正在校验更新文件…", "Verifying the update file…"),
                Progress::Installing => {
                    Text::new("正在准备安装更新…", "Preparing to install the update…")
                }
                Progress::Restarting => Text::new("正在完成更新…", "Finishing the update…"),
                Progress::Ready => return,
            };
            let _ = tx.send_blocking(Event::Progress(text));
        })
    })();
    match result {
        Ok(StartupOutcome::Ready) => Event::Ready,
        Ok(StartupOutcome::PlatformInstallerStarted) => {
            #[cfg(all(target_os = "macos", feature = "macos-auto-update"))]
            let reason = Text::new(
                "系统更新流程已结束，当前版本仍需验证。",
                "The system update process ended. The current version still needs to be verified.",
            );
            #[cfg(not(all(target_os = "macos", feature = "macos-auto-update")))]
            let reason = Text::new(
                "已打开系统更新安装器，当前版本仍需验证。",
                "The system update installer opened. The current version still needs to be verified.",
            );
            Event::Blocked(Diagnostic::new(
                reason,
                Text::new(
                    "请确认安装是否完成，再重新启动吉吉。若安装未完成，可重新检查更新。",
                    "Confirm that installation has finished, then restart Jiji. If it has not finished, check for updates again.",
                ),
            ))
        }
        Ok(StartupOutcome::RestartRequired(path)) => {
            // 成功时新进程替换当前进程，并重新验证更新策略。
            let _ = runtime::restart_linux(&path);
            Event::Blocked(Diagnostic::new(
                Text::new(
                    "更新已安装，但无法重新启动。",
                    "The update was installed, but the app could not restart.",
                ),
                Text::new(
                    "请检查系统运行库是否齐全，然后关闭应用并重新启动。",
                    "Check that the required system libraries are installed, then close and restart the app.",
                ),
            ))
        }
        Err(error) => Event::Blocked(Diagnostic::from(error)),
    }
}

/// Android 0.4.0 Rust API 尚未暴露 Context.filesDir，缺原生桥时拒绝猜测沙箱路径。
pub fn private_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")))
            .filter(|p| p.is_absolute())
            .map(|p| p.join("top.maplayer.collaboration"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|p| {
                PathBuf::from(p).join("Library/Application Support/top.maplayer.collaboration")
            })
            .filter(|p| p.is_absolute())
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("SurrealCollaboration"))
            .filter(|p| p.is_absolute())
    }
    #[cfg(all(target_os = "android", feature = "android-documents"))]
    {
        surreal_ck_native_updater_platform::android::private_data_dir()
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "windows",
        all(target_os = "android", feature = "android-documents")
    )))]
    {
        None
    }
}

#[cfg(not(any(
    all(target_os = "macos", feature = "macos-auto-update"),
    all(target_os = "windows", feature = "windows-auto-update"),
    all(target_os = "android", feature = "android-auto-update")
)))]
fn run_config(
    config: &runtime::RuntimeConfig,
    progress: impl FnMut(Progress),
) -> Result<StartupOutcome, runtime::RuntimeError> {
    runtime::run_startup(config, progress)
}
// 仅 macOS 安装器与生命周期测试使用。终态回调释放当前代的发送端。
#[cfg(any(test, all(target_os = "macos", feature = "macos-auto-update")))]
mod callback_lifecycle {
    use async_channel::Sender;
    use std::sync::Mutex;

    struct Active {
        generation: u64,
        _sender: Sender<()>,
    }
    pub(super) struct Registry {
        state: Mutex<(u64, Option<Active>)>,
    }
    pub(super) struct Registration<'a> {
        registry: &'a Registry,
        generation: u64,
        detached: bool,
    }
    impl Registry {
        pub(super) const fn new() -> Self {
            Self {
                state: Mutex::new((0, None)),
            }
        }
        pub(super) fn begin(&self, sender: Sender<()>) -> Option<Registration<'_>> {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            if state.1.is_some() {
                return None;
            }
            state.0 = state.0.checked_add(1)?;
            let generation = state.0;
            state.1 = Some(Active {
                generation,
                _sender: sender,
            });
            Some(Registration {
                registry: self,
                generation,
                detached: false,
            })
        }
        pub(super) fn finish(&self, generation: u64) {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            if state
                .1
                .as_ref()
                .is_some_and(|active| active.generation == generation)
            {
                state.1 = None;
            }
        }
    }
    impl Registration<'_> {
        pub(super) fn generation(&self) -> u64 {
            self.generation
        }
        pub(super) fn detach(mut self) {
            self.detached = true;
        }
    }
    impl Drop for Registration<'_> {
        fn drop(&mut self) {
            if !self.detached {
                self.registry.finish(self.generation);
            }
        }
    }
}

#[cfg(all(target_os = "macos", feature = "macos-auto-update"))]
fn run_config(
    config: &runtime::RuntimeConfig,
    progress: impl FnMut(Progress),
) -> Result<StartupOutcome, runtime::RuntimeError> {
    use surreal_ck_native_updater_platform::{InstallRequest, sparkle};
    static STATUS: callback_lifecycle::Registry = callback_lifecycle::Registry::new();
    extern "C" fn report(generation: u64, terminal: bool, _value: *const std::ffi::c_char) {
        // 原生错误文本可能含更新地址或本机路径。UI 只消费终态通知。
        if terminal {
            STATUS.finish(generation);
        }
    }
    let (sender, finished) = async_channel::bounded(1);
    let outcome = runtime::run_startup_with_installer(config, progress, |release, bytes| {
        let request = InstallRequest::from_verified_policy(release, bytes)
            .map_err(|_| runtime::RuntimeError::InvalidState)?;
        let registration = STATUS.begin(sender).ok_or(runtime::RuntimeError::Busy)?;
        sparkle::start(&request, registration.generation(), report)
            .map_err(|_| runtime::RuntimeError::UnsupportedInstaller)?;
        // 同步启动错误由RAII释放；异步失败由带generation的terminal回调释放。
        registration.detach();
        Ok(())
    })?;
    if outcome == StartupOutcome::PlatformInstallerStarted {
        // 等 Sparkle 的终态回调和核心更新锁都已释放，再向 UI 报告可重试。
        let _ = finished.recv_blocking();
    }
    Ok(outcome)
}

#[cfg(all(target_os = "android", feature = "android-auto-update"))]
fn run_config(
    config: &runtime::RuntimeConfig,
    progress: impl FnMut(Progress),
) -> Result<StartupOutcome, runtime::RuntimeError> {
    use surreal_ck_native_updater_platform::{InstallRequest, InstallState, android};
    runtime::run_startup_with_installer(config, progress, |release, bytes| {
        let request = InstallRequest::from_verified_policy(release, bytes)
            .map_err(|_| runtime::RuntimeError::InvalidState)?;
        match android::start(&request).map_err(|_| runtime::RuntimeError::UnsupportedInstaller)? {
            InstallState::Started => Ok(()),
            InstallState::PendingSystemConsent => Err(runtime::RuntimeError::SystemConsentRequired),
            _ => Err(runtime::RuntimeError::UnsupportedInstaller),
        }
    })
}

#[cfg(all(target_os = "windows", feature = "windows-auto-update"))]
fn run_config(
    config: &runtime::RuntimeConfig,
    progress: impl FnMut(Progress),
) -> Result<StartupOutcome, runtime::RuntimeError> {
    use surreal_ck_native_updater_platform::{InstallRequest, windows};
    let mut pending = None;
    let outcome = runtime::run_startup_with_installer(config, progress, |release, bytes| {
        let request = InstallRequest::from_verified_policy(release, bytes)
            .map_err(|_| runtime::RuntimeError::InvalidState)?;
        pending = Some(
            windows::prepare(windows::VerifiedUpdate {
                bytes: request.bytes(),
                sha256: &release.sha256,
                publisher: &release.publisher,
                old_version: env!("CARGO_PKG_VERSION"),
                target_version: &release.version,
            })
            .map_err(|_| runtime::RuntimeError::UnsupportedInstaller)?,
        );
        Ok(())
    })?;
    if matches!(outcome, StartupOutcome::PlatformInstallerStarted) {
        // 仅已验证策略/文件且helper确认交接后退出；业务未挂载，无采集会话。
        // helper还必须等待旧PID退出、验证安装和重启；此处绝不发送Ready。
        pending
            .ok_or(runtime::RuntimeError::InvalidState)?
            .arm_for_exit()
            .map_err(|_| runtime::RuntimeError::UnsupportedInstaller)?;
        std::process::exit(0);
    }
    Ok(outcome)
}

#[cfg(test)]
mod callback_tests {
    use super::callback_lifecycle::Registry;

    #[test]
    fn synchronous_start_failure_releases_registration_and_allows_retry() {
        let registry = Registry::new();
        let (sender, receiver) = async_channel::bounded(1);
        let attempt = registry.begin(sender).unwrap();
        drop(attempt);
        assert!(receiver.is_closed());
        let (sender, _) = async_channel::bounded(1);
        assert!(registry.begin(sender).is_some());
    }
    #[test]
    fn terminal_closes_channel_and_late_old_callbacks_cannot_touch_retry() {
        let registry = Registry::new();
        let (sender, receiver) = async_channel::bounded(1);
        let attempt = registry.begin(sender).unwrap();
        let old = attempt.generation();
        attempt.detach();
        registry.finish(old);
        assert!(receiver.is_closed());
        let (sender, newer) = async_channel::bounded(1);
        let attempt = registry.begin(sender).unwrap();
        let current = attempt.generation();
        assert_ne!(old, current);
        attempt.detach();
        registry.finish(old);
        assert!(!newer.is_closed());
        registry.finish(current);
        assert!(newer.is_closed());
    }
    #[test]
    fn terminal_before_start_returns_releases_the_sender() {
        let registry = Registry::new();
        let (sender, receiver) = async_channel::bounded(1);
        let attempt = registry.begin(sender).unwrap();
        registry.finish(attempt.generation());
        attempt.detach();
        assert!(receiver.is_closed());
    }
    #[test]
    fn active_attempt_rejects_overlap_without_closing_current_channel() {
        let registry = Registry::new();
        let (sender, receiver) = async_channel::bounded(1);
        let attempt = registry.begin(sender).unwrap();
        let (second, second_receiver) = async_channel::bounded(1);
        assert!(registry.begin(second).is_none());
        assert!(second_receiver.is_closed());
        assert!(!receiver.is_closed());
        drop(attempt);
        assert!(receiver.is_closed());
    }
}
