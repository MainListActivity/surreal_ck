use surreal_ck_native_updater::{UpdateError, runtime::RuntimeError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Text {
    zh: &'static str,
    en: &'static str,
}
impl Text {
    pub(crate) const fn new(zh: &'static str, en: &'static str) -> Self {
        Self { zh, en }
    }
    pub fn get(self, english: bool) -> &'static str {
        crate::lang::select(english, self.zh, self.en)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Diagnostic {
    pub reason: &'static str,
    pub hint: &'static str,
    reason_en: &'static str,
    hint_en: &'static str,
}

impl Diagnostic {
    pub const INTERRUPTED: Self = Self::new(
        Text::new(
            "更新检查意外停止。",
            "The update check stopped unexpectedly.",
        ),
        Text::new(
            "请重新检查更新。若问题持续，请关闭应用后重新启动。",
            "Check for updates again. If this continues, close and restart the app.",
        ),
    );

    pub(super) const NOT_CONFIGURED: Self = Self::new(
        Text::new(
            "尚未配置可信更新服务，暂不能打开应用。",
            "A trusted update service has not been configured. The app cannot open yet.",
        ),
        Text::new(
            "请从官方发布页获取适用于此设备的版本。",
            "Get the version for this device from the official release page.",
        ),
    );

    pub(super) const fn new(reason: Text, hint: Text) -> Self {
        Self {
            reason: reason.zh,
            hint: hint.zh,
            reason_en: reason.en,
            hint_en: hint.en,
        }
    }
    pub fn reason_for(self, english: bool) -> &'static str {
        crate::lang::select(english, self.reason, self.reason_en)
    }
    pub fn hint_for(self, english: bool) -> &'static str {
        crate::lang::select(english, self.hint, self.hint_en)
    }
}

impl From<RuntimeError> for Diagnostic {
    fn from(error: RuntimeError) -> Self {
        use UpdateError::*;

        const NETWORK: Text = Text::new(
            "请检查网络、DNS 或代理设置，恢复连接后重试，也可稍后再试。",
            "Check your network, DNS or proxy settings, then retry when connected. You can also try again later.",
        );
        const POLICY: Text = Text::new(
            "请稍后重试。若问题持续，请向支持人员提供此提示和客户端版本。",
            "Try again later. If the problem continues, give support this message and your client version.",
        );
        const PACKAGE: Text = Text::new(
            "请从官方发布页获取适用于此设备的安装包。",
            "Get the installer for this device from the official release page.",
        );
        const STORAGE: Text = Text::new(
            "请检查磁盘空间及应用数据目录的读写权限，再重试。",
            "Check disk space and read/write access to the app data folder, then retry.",
        );

        match error {
            RuntimeError::Security(error) => match error {
                NotConfigured => Self::NOT_CONFIGURED,
                NetworkUnavailable => Self::new(
                    Text::new(
                        "无法连接更新服务。",
                        "Unable to connect to the update service.",
                    ),
                    NETWORK,
                ),
                InvalidSignature => Self::new(
                    Text::new(
                        "更新策略签名验证失败。",
                        "The update policy signature could not be verified.",
                    ),
                    POLICY,
                ),
                InvalidEnvelope | InvalidPolicy | WrongApplication | InvalidVersion => Self::new(
                    Text::new(
                        "更新策略无效或不适用于此客户端。",
                        "The update policy is invalid or does not apply to this client.",
                    ),
                    POLICY,
                ),
                Expired => Self::new(
                    Text::new("更新策略已过期。", "The update policy has expired."),
                    POLICY,
                ),
                ClockRollback => Self::new(
                    Text::new(
                        "系统时间早于上次检查。",
                        "The system time is earlier than the last check.",
                    ),
                    Text::new(
                        "请检查系统日期和时间，启用自动时间同步后重试。",
                        "Check the system date and time, turn on automatic time synchronization, and retry.",
                    ),
                ),
                PolicyRollback | Downgrade => Self::new(
                    Text::new(
                        "更新策略或版本低于已验证的记录。",
                        "The update policy or version is older than the verified record.",
                    ),
                    POLICY,
                ),
                UnsupportedTarget => Self::new(
                    Text::new(
                        "更新策略未提供此系统或架构的版本。",
                        "The update policy does not include a version for this system or architecture.",
                    ),
                    PACKAGE,
                ),
                UnsafeDownload => Self::new(
                    Text::new(
                        "更新下载地址未通过安全检查。",
                        "The update download address did not pass security checks.",
                    ),
                    POLICY,
                ),
                ArtifactMismatch => Self::new(
                    Text::new(
                        "更新文件与可信策略记录不符。",
                        "The update file does not match the trusted policy.",
                    ),
                    POLICY,
                ),
                NativeInstallationRequired => Self::new(
                    Text::new(
                        "此更新需要系统安装器。",
                        "This update requires the system installer.",
                    ),
                    PACKAGE,
                ),
            },
            RuntimeError::Io(_) => Self::new(
                Text::new(
                    "无法读取或写入更新数据。",
                    "Unable to read or write update data.",
                ),
                STORAGE,
            ),
            RuntimeError::InvalidState => Self::new(
                Text::new(
                    "更新配置或本地验证记录异常。",
                    "The update configuration or local verification record is invalid.",
                ),
                POLICY,
            ),
            RuntimeError::Busy => Self::new(
                Text::new(
                    "另一项更新检查尚未结束。",
                    "Another update check is still running.",
                ),
                Text::new(
                    "请等待检查完成，或关闭其他吉吉窗口后重试。",
                    "Wait for the check to finish, or close other Jiji windows and retry.",
                ),
            ),
            RuntimeError::UnsafeArchive => Self::new(
                Text::new(
                    "更新包未通过安全检查。",
                    "The update package did not pass security checks.",
                ),
                POLICY,
            ),
            RuntimeError::UnsupportedInstaller => Self::new(
                Text::new(
                    "无法启动系统更新安装器。",
                    "Unable to start the system update installer.",
                ),
                PACKAGE,
            ),
            RuntimeError::SystemConsentRequired => Self::new(
                Text::new(
                    "Android 需要系统安装授权。",
                    "Android requires system permission to install this update.",
                ),
                Text::new(
                    "请在系统设置中授权安装，然后重新启动吉吉。",
                    "Allow installation in system settings, then restart Jiji.",
                ),
            ),
            RuntimeError::DownloadFailed => Self::new(
                Text::new(
                    "无法下载必需更新。",
                    "Unable to download the required update.",
                ),
                NETWORK,
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_offer_specific_help_without_forwarding_error_details() {
        let network = Diagnostic::from(RuntimeError::Security(UpdateError::NetworkUnavailable));
        assert_eq!(network.reason, "无法连接更新服务。");
        assert_eq!(
            network.reason_for(true),
            "Unable to connect to the update service."
        );
        assert!(network.hint_for(true).contains("DNS or proxy"));
        assert!(network.hint.contains("DNS 或代理"));
        let signature = Diagnostic::from(RuntimeError::Security(UpdateError::InvalidSignature));
        assert_eq!(signature.reason, "更新策略签名验证失败。");
        assert_ne!(network.hint, signature.hint);
        let io = Diagnostic::from(RuntimeError::Io(std::io::Error::other(
            "private-path-marker",
        )));
        assert!(io.hint.contains("磁盘空间"));
        assert!(!io.reason.contains("private-path-marker"));
        assert!(!io.hint.contains("private-path-marker"));
        assert!(!io.hint_for(true).contains("private-path-marker"));
        assert!(!io.reason_for(true).contains("private-path-marker"));
    }
}
