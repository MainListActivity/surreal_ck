use surreal_ck_native_updater::{UpdateError, runtime::RuntimeError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Diagnostic {
    pub reason: &'static str,
    pub hint: &'static str,
}

impl Diagnostic {
    pub const INTERRUPTED: Self = Self::new(
        "更新检查意外停止。",
        "请重新检查更新。若问题持续，请关闭应用后重新启动。",
    );

    pub(super) const NOT_CONFIGURED: Self = Self::new(
        "尚未配置可信更新服务，暂不能打开应用。",
        "请从官方发布页获取适用于此设备的版本。",
    );

    pub(super) const fn new(reason: &'static str, hint: &'static str) -> Self {
        Self { reason, hint }
    }
}

impl From<RuntimeError> for Diagnostic {
    fn from(error: RuntimeError) -> Self {
        use UpdateError::*;

        const NETWORK: &str = "请检查网络、DNS 或代理设置，恢复连接后重试，也可稍后再试。";
        const POLICY: &str = "请稍后重试。若问题持续，请向支持人员提供此提示和客户端版本。";
        const PACKAGE: &str = "请从官方发布页获取适用于此设备的安装包。";
        const STORAGE: &str = "请检查磁盘空间及应用数据目录的读写权限，再重试。";

        match error {
            RuntimeError::Security(error) => match error {
                NotConfigured => Self::NOT_CONFIGURED,
                NetworkUnavailable => Self::new("无法连接更新服务。", NETWORK),
                InvalidSignature => Self::new("更新策略签名验证失败。", POLICY),
                InvalidEnvelope | InvalidPolicy | WrongApplication | InvalidVersion => {
                    Self::new("更新策略无效或不适用于此客户端。", POLICY)
                }
                Expired => Self::new("更新策略已过期。", POLICY),
                ClockRollback => Self::new(
                    "系统时间早于上次检查。",
                    "请检查系统日期和时间，启用自动时间同步后重试。",
                ),
                PolicyRollback | Downgrade => Self::new("更新策略或版本低于已验证的记录。", POLICY),
                UnsupportedTarget => Self::new("更新策略未提供此系统或架构的版本。", PACKAGE),
                UnsafeDownload => Self::new("更新下载地址未通过安全检查。", POLICY),
                ArtifactMismatch => Self::new("更新文件与可信策略记录不符。", POLICY),
                NativeInstallationRequired => Self::new("此更新需要系统安装器。", PACKAGE),
            },
            RuntimeError::Io(_) => Self::new("无法读取或写入更新数据。", STORAGE),
            RuntimeError::InvalidState => Self::new("更新配置或本地验证记录异常。", POLICY),
            RuntimeError::Busy => Self::new(
                "另一项更新检查尚未结束。",
                "请等待检查完成，或关闭其他吉吉窗口后重试。",
            ),
            RuntimeError::UnsafeArchive => Self::new("更新包未通过安全检查。", POLICY),
            RuntimeError::UnsupportedInstaller => Self::new("无法启动系统更新安装器。", PACKAGE),
            RuntimeError::SystemConsentRequired => Self::new(
                "Android 需要系统安装授权。",
                "请在系统设置中授权安装，然后重新启动吉吉。",
            ),
            RuntimeError::DownloadFailed => Self::new("无法下载必需更新。", NETWORK),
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
    }
}
