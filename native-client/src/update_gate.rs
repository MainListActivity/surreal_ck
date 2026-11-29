//! 更新门禁的界面状态机：校验通过前始终锁定，失败后必须能重新发起检查。
//!
//! 状态只描述界面该显示什么、按钮该不该可点；签名校验与放行判定仍在
//! `native-updater` 里，这里绝不因为界面状态而放行任何会话。
/// 门禁界面状态（纯逻辑，便于单测）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateState {
    /// 主状态文案：检查进度或失败原因。
    pub status: String,
    /// 失败时的脱敏排查提示；检查中与成功后为空。
    pub hint: String,
    /// 上次检查是否已结束：只有已结束且未通过才允许重新检查。
    pub can_retry: bool,
    /// 检查是否在进行中：用于防重入，请求期间禁用按钮。
    pub in_flight: bool,
    /// 是否保持锁定：只有可信策略校验通过才允许进入协作空间。
    pub locked: bool,
}
impl Default for GateState {
    fn default() -> Self {
        Self {
            status: "正在验证更新…".into(),
            hint: String::new(),
            can_retry: false,
            in_flight: true,
            locked: true,
        }
    }
}
impl GateState {
    /// 发起一次检查：清空上次结果，按钮在检查期间禁用。
    pub fn begin_check(&mut self) {
        self.status = "正在验证更新…".into();
        self.hint.clear();
        self.can_retry = false;
        self.in_flight = true;
        self.locked = true;
    }
    /// 检查过程中的进度文案。
    pub fn on_status(&mut self, text: String) {
        self.status = text;
        self.hint.clear();
    }
    /// 可信策略校验通过：这是唯一解除锁定的入口。
    pub fn on_ready(&mut self) {
        self.status = "更新验证完成。".into();
        self.hint.clear();
        self.can_retry = false;
        self.in_flight = false;
        self.locked = false;
    }
    /// 检查失败：保持锁定，但必须让用户能重新发起检查。
    pub fn on_failed(&mut self, reason: String, hint: String) {
        self.status = reason;
        self.hint = hint;
        self.can_retry = true;
        self.in_flight = false;
        self.locked = true;
    }
    /// 检查意外中断（通道关闭却没有终态）：同样保持锁定并允许重试。
    /// 已经显示具体失败原因时保留该原因，只补上排查提示。
    pub fn on_interrupted(&mut self) {
        if self.status.is_empty() || self.status.starts_with("正在") {
            self.status = "更新检查意外中断，应用保持锁定。".into();
        }
        self.hint = "请点击「重新检查更新」重新发起检查；若仍失败请联系管理员。".into();
        self.can_retry = true;
        self.in_flight = false;
        self.locked = true;
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_state_locks_and_disables_retry() {
        let state = GateState::default();
        assert!(state.locked);
        assert!(!state.can_retry);
        assert!(state.in_flight);
        assert_eq!(state.status, "正在验证更新…");
    }
    #[test]
    fn failure_keeps_lock_and_allows_retry() {
        let mut state = GateState::default();
        state.on_failed(
            "无法连接更新服务，未能获取可信更新策略。".into(),
            "请检查网络连接、代理与防火墙设置后点击「重新检查更新」。".into(),
        );
        assert!(state.locked, "校验未通过时必须保持锁定");
        assert!(state.can_retry, "失败后必须能重新发起检查");
        assert!(!state.in_flight);
        assert_eq!(state.status, "无法连接更新服务，未能获取可信更新策略。");
        assert!(state.hint.contains("重新检查更新"));
    }
    #[test]
    fn retry_disables_button_while_checking_and_restores_it_after() {
        let mut state = GateState::default();
        state.on_failed("失败。".into(), "提示。".into());
        assert!(state.can_retry);
        state.begin_check();
        assert!(!state.can_retry, "检查进行中必须禁用按钮防重入");
        assert!(state.in_flight);
        assert!(state.locked);
        state.on_failed("再次失败。".into(), "提示。".into());
        assert!(state.can_retry, "检查结束后按钮恢复可点");
    }
    #[test]
    fn only_ready_unlocks() {
        let mut state = GateState::default();
        state.on_ready();
        assert!(!state.locked);
        assert!(!state.can_retry, "已放行时不需要重试");
        assert!(!state.in_flight);
        assert_eq!(state.status, "更新验证完成。");
    }
    #[test]
    fn interrupted_check_still_allows_retry() {
        let mut state = GateState::default();
        state.on_interrupted();
        assert!(state.locked);
        assert!(state.can_retry);
        assert!(!state.in_flight);
        assert!(state.status.contains("意外中断"));
    }
    #[test]
    fn interruption_keeps_an_existing_failure_reason() {
        let mut state = GateState::default();
        state.on_status("系统更新安装器已启动，完成安装并重启前应用保持锁定。".into());
        state.on_interrupted();
        assert_eq!(
            state.status,
            "系统更新安装器已启动，完成安装并重启前应用保持锁定。"
        );
        assert!(state.hint.contains("重新检查更新"));
        assert!(state.can_retry);
    }
    #[test]
    fn progress_clears_previous_hint() {
        let mut state = GateState::default();
        state.on_failed("失败。".into(), "旧提示。".into());
        state.on_status("正在验证最新版本…".into());
        assert!(state.hint.is_empty(), "新一轮检查不应显示上次的排查提示");
        assert_eq!(state.status, "正在验证最新版本…");
    }
}
