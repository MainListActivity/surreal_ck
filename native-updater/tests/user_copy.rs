//! 更新失败的用户可见文案：中文、脱敏，且失败时门禁始终保持关闭。
use surreal_ck_native_updater::runtime::RuntimeError;
use surreal_ck_native_updater::{Gate, GateStatus, UpdateError};

/// 全部失败原因：文案与门禁行为都要覆盖，不能只覆盖常见几种。
fn every_error() -> Vec<UpdateError> {
    vec![
        UpdateError::NotConfigured,
        UpdateError::NetworkUnavailable,
        UpdateError::InvalidEnvelope,
        UpdateError::InvalidSignature,
        UpdateError::InvalidPolicy,
        UpdateError::WrongApplication,
        UpdateError::Expired,
        UpdateError::ClockRollback,
        UpdateError::PolicyRollback,
        UpdateError::UnsupportedTarget,
        UpdateError::InvalidVersion,
        UpdateError::Downgrade,
        UpdateError::UnsafeDownload,
        UpdateError::ArtifactMismatch,
        UpdateError::NativeInstallationRequired,
    ]
}

#[test]
fn every_failure_has_chinese_reason_and_hint() {
    for error in every_error() {
        let reason = error.reason();
        let hint = error.hint();
        assert!(!reason.is_empty(), "{error:?} 缺少失败原因");
        assert!(!hint.is_empty(), "{error:?} 缺少排查提示");
        assert!(reason.ends_with('。'), "失败原因应是完整句子：{reason}");
        assert!(
            reason.chars().any(|c| c as u32 > 0x4e00),
            "失败原因应为中文：{reason}"
        );
        assert!(
            hint.chars().any(|c| c as u32 > 0x4e00),
            "排查提示应为中文：{hint}"
        );
    }
}

#[test]
fn user_visible_copy_leaks_no_internal_detail() {
    for error in every_error() {
        let reason = error.reason();
        let hint = error.hint();
        for forbidden in [
            "Security(",
            "UpdateError",
            "RuntimeError",
            "http://",
            "https://",
            "0x",
            "key",
            "token",
            "secret",
            "policy_hash",
        ] {
            assert!(
                !reason.contains(forbidden) && !hint.contains(forbidden),
                "{forbidden} 不得出现在用户可见文案：{reason} / {hint}"
            );
        }
    }
}

#[test]
fn network_unavailable_explains_how_to_recover() {
    let error = UpdateError::NetworkUnavailable;
    assert!(error.reason().contains("更新服务"));
    assert!(error.hint().contains("重新检查更新"));
    assert!(error.hint().contains("锁定"), "失败时必须说明保持锁定");
    assert!(
        error.hint().contains("签名校验"),
        "必须说明签名校验没有关闭"
    );
}

#[test]
fn runtime_error_reuses_the_trust_core_reason() {
    let error = RuntimeError::Security(UpdateError::NetworkUnavailable);
    assert_eq!(error.reason(), UpdateError::NetworkUnavailable.reason());
    assert_eq!(error.hint(), UpdateError::NetworkUnavailable.hint());
    assert!(!error.reason().contains("Security("));
    // io 细节不能带进用户可见文案。
    let io = RuntimeError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "/home/user/.local/share/top.maplayer.collaboration/update-state",
    ));
    assert!(!io.reason().contains("/home/"));
    assert!(!io.hint().contains("/home/"));
}

#[test]
fn blocked_gate_never_unlocks_for_any_failure() {
    for error in every_error() {
        let mut gate = Gate::default();
        gate.block(error.clone());
        assert!(!gate.can_enter(), "{error:?} 时门禁必须保持关闭");
        assert!(matches!(gate.status(), GateStatus::Blocked(_)));
        assert!(gate.acceptance().is_none(), "{error:?} 时不得留下放行凭据");
    }
}
