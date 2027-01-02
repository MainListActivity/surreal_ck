//! Application-owned display language. The host locale is the default; the
//! existing English/中文 control can override it for this running application.
//! Never read the reactive graph from a worker, wire codec or persisted model.
use nsh_core::element::reactive::{provide_context, use_context};
use nsh_core::prelude::*;

pub(crate) fn host_english(tag: &str) -> bool {
    tag.split(['-', '_'])
        .next()
        .is_some_and(|part| part.eq_ignore_ascii_case("en"))
}

#[derive(Clone, Copy)]
pub(crate) struct Language {
    #[cfg(any(feature = "experimental-enterprise-signaling", test))]
    manual: Signal<Option<bool>>,
    effective: Memo<bool>,
}
impl Language {
    fn new(manual: Option<bool>) -> Self {
        let manual = signal(manual);
        let effective = computed(move || {
            manual
                .get()
                .unwrap_or_else(|| host_english(locale().as_str()))
        });
        Self {
            #[cfg(any(feature = "experimental-enterprise-signaling", test))]
            manual,
            effective,
        }
    }
    pub(crate) fn get(self) -> bool {
        self.effective.get()
    }
    pub(crate) fn get_untracked(self) -> bool {
        self.effective.get_untracked()
    }
    #[cfg(any(feature = "experimental-enterprise-signaling", test))]
    pub(crate) fn set(self, english: bool) {
        self.manual.set(Some(english));
    }
}

pub(crate) fn install() {
    install_with_override(None);
}
fn install_with_override(manual: Option<bool>) {
    // App and its nested Collaboration root both install the theme. Never
    // replace an existing application language signal or remount their state.
    if use_context::<Language>().is_some() {
        return;
    }
    let language = Language::new(manual);
    provide_context(language);
    // Keep #1484's existing worker-readable locale flag in sync with UI.
    // No keychain access or record changes are performed here.
    #[cfg(all(
        target_os = "macos",
        feature = "experimental-enterprise-signaling",
        not(test)
    ))]
    {
        // Preserve the original synchronous startup initialization before an
        // identity worker can restore history, then follow future UI changes.
        crate::collaboration::history::set_keychain_locale(if language.get_untracked() {
            "en"
        } else {
            "zh"
        });
        effect(move || {
            crate::collaboration::history::set_keychain_locale(if language.get() {
                "en"
            } else {
                "zh"
            })
        });
    }
}

// Preserve original design fixtures independent of runner language. The new
// explicit locale acceptance uses the actual platform locale instead.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(crate) fn install_fixture() {
    let from_host = std::env::args().any(|arg| arg == "--language-from-host");
    install_with_override((!from_host).then_some(false));
    if from_host {
        let language = current();
        effect(move || {
            eprintln!(
                "locale-fixture:host={}:english={}",
                locale().as_str(),
                language.get()
            )
        });
    }
}

/// The current *UI* language. Pure model methods take an explicit bool instead.
pub(crate) fn current() -> Language {
    if let Some(language) = use_context::<Language>() {
        language
    } else {
        // Standalone design components can mount without App.
        let language = Language::new(None);
        provide_context(language);
        language
    }
}
pub(crate) fn english() -> bool {
    current().get()
}
/// Keep the five existing navigation rails' Chinese geometry, but leave
/// enough single-line width for the English labels inside the same rails.
pub(crate) fn navigation_button_width() -> f32 {
    if english() { 68. } else { 58. }
}
pub(crate) fn select(english: bool, zh: &'static str, en: &'static str) -> &'static str {
    if english { en } else { zh }
}
pub(crate) fn copy(zh: &'static str, en: &'static str) -> &'static str {
    select(english(), zh, en)
}
/// Capture the shared handle once; builders subscribe to it when rendered.
/// This never remounts the containing panel and never mutates its draft.
pub(crate) fn label(
    zh: &'static str,
    en: &'static str,
) -> impl Fn() -> &'static str + Copy + 'static {
    let language = current();
    move || select(language.get(), zh, en)
}

#[path = "lang_catalog.rs"]
mod catalog;
#[path = "lang_status_catalog.rs"]
mod diagnostics;

// Only pass fixed, application-authored labels to these functions. They are
// intentionally distinct from ordinary `text(data)` / diagnostic values.
pub(crate) fn known_for(english: bool, zh: &'static str) -> &'static str {
    if english {
        catalog::english_for(zh).unwrap_or(zh)
    } else {
        zh
    }
}
pub(crate) fn known(zh: &'static str) -> &'static str {
    known_for(english(), zh)
}
pub(crate) fn known_label(zh: &'static str) -> impl Fn() -> &'static str + Copy + 'static {
    let language = current();
    move || known_for(language.get(), zh)
}
/// Application-generated status/error strings only. Unknown original diagnostics
/// remain verbatim; no translation is inferred from their contents or used for
/// authorization decisions.
const KEYCHAIN_COPY: [(&str, &str); 5] = [
    (
        "升级后若 macOS 请求访问聊天密钥，请核对请求来自吉吉。仅在系统弹窗要求时输入钥匙串密码（通常是 Mac 登录密码）。可允许本次访问或选「始终允许」。拒绝后原记录保留，可重新连接。",
        "After an update, check that the macOS request for your chat key is from 吉吉. If prompted, enter your keychain password (usually your Mac login password) only in the system dialog. Allow once or select Always Allow. If you deny access, your history stays on this Mac. Reconnect to try again.",
    ),
    (
        "未获得 macOS 钥匙串访问权限。请解锁登录钥匙串，重新连接并在系统弹窗中核对应用后授权。原记录已保留。",
        "Keychain access was denied. Your history is intact. Unlock your login keychain, reconnect and verify the app before allowing access.",
    ),
    (
        "在 macOS 钥匙串中未找到原聊天密钥。请恢复原登录钥匙串后重新连接。原记录已保留。",
        "The original chat key is missing. Your history is intact. Restore your original login keychain and reconnect.",
    ),
    (
        "等待 macOS 钥匙串超时。请检查系统授权弹窗，处理后重新连接。原记录已保留。",
        "Keychain access timed out. Your history is intact. Check for a macOS prompt, respond and reconnect.",
    ),
    (
        "无法访问 macOS 钥匙串。请检查登录钥匙串是否可用后重新连接。原记录已保留。",
        "The keychain is unavailable. Your history is intact. Check your login keychain and reconnect.",
    ),
];

pub(crate) fn display_status(english: bool, original: &str) -> String {
    // The five existing #1484 presentation messages may have been received
    // before a language change. Keep their exact wording in either language.
    if let Some((zh, en)) = KEYCHAIN_COPY
        .iter()
        .find(|(zh, en)| original == *zh || original == *en)
    {
        return select(english, zh, en).to_owned();
    }
    if !english {
        return original.to_owned();
    }
    if let Some(text) = diagnostics::english_for(original) {
        return text.to_owned();
    }
    if let Some(code) = original
        .strip_prefix("服务返回 HTTP ")
        .and_then(|s| s.strip_suffix("；未建立或扩大访问权限"))
        .filter(|s| s.parse::<u16>().is_ok())
    {
        return format!("Service returned HTTP {code}; access was not granted or expanded");
    }
    // Local file progress and receipt counters are numeric templates only.
    if let Some(amount) = original
        .strip_prefix("正在传输 · ")
        .and_then(|v| v.strip_suffix(" 字节"))
        && amount
            .split_once(" / ")
            .is_some_and(|(a, b)| a.parse::<u64>().is_ok() && b.parse::<u64>().is_ok())
    {
        return format!("Transferring · {amount} bytes");
    }
    if let Some(count) = original
        .strip_prefix("文件通道已关闭。原会话确认保存 ")
        .and_then(|s| s.strip_suffix(" 个文件；已保存文件不会撤回。"))
        .filter(|v| v.parse::<usize>().is_ok())
    {
        return format!(
            "File channel closed. {count} files were confirmed saved in the original conversation; saved files will not be withdrawn."
        );
    }
    // A flattened failure wrapper has no source provenance for its detail.
    // Translate only the app-authored outer text; typed bridge failures
    // separately translate an explicitly authored detail.
    if let Some(raw) = original.strip_prefix("失败：") {
        return format!("Failed: {raw}");
    }
    // Only the application's generated diagnostic wrappers are recognized.
    // An unrecognized inner diagnostic remains verbatim.
    for (zh_prefix, zh_suffix, en_prefix, en_suffix) in [
        ("连接状态：", "", "Connection status: ", ""),
        ("连接状态 ", "", "Connection status: ", ""),
        (
            "群聊关闭未确认，未清除：",
            "",
            "Group chat closure unconfirmed; records not cleared: ",
            "",
        ),
        (
            "聊天关闭未确认，未开始新登录：",
            "。请退出应用确认断开。",
            "Chat closure unconfirmed; new sign-in not started: ",
            ". Exit the app to confirm disconnection.",
        ),
        (
            "聊天关闭未确认，未切换工作区：",
            "。请退出应用确认断开。",
            "Chat closure unconfirmed; workspace not switched: ",
            ". Exit the app to confirm disconnection.",
        ),
        (
            "切换未完成：",
            "。已保留原会话与成员；服务端最近选择可能已更新。",
            "Workspace switch incomplete: ",
            ". Original conversations and members are retained; the server's latest selection may have changed.",
        ),
        ("登录未完成：", "", "Sign-in incomplete: ", ""),
        (
            "身份已验证，当前工作区成员读取失败：",
            "。可明确选择工作区后重试。",
            "Identity verified, but workspace members could not be read: ",
            ". Explicitly select the workspace and try again.",
        ),
        (
            "企业文件界面未建立：",
            "",
            "Team file interface not established: ",
            "",
        ),
        (
            "本地登录已清除，但聊天关闭未确认：",
            "。请退出应用确认断开。",
            "Local sign-in cleared, but chat closure unconfirmed: ",
            ". Exit the app to confirm disconnection.",
        ),
        (
            "本地聊天已停止；远端结束状态未确认：",
            "",
            "Local chat stopped; remote closure unconfirmed: ",
            "",
        ),
        (
            "本地聊天已停止；远端结束未确认：",
            "",
            "Local chat stopped; remote closure unconfirmed: ",
            "",
        ),
        (
            "聊天关闭未确认：",
            "。请退出应用确认断开。",
            "Chat closure unconfirmed: ",
            ". Exit the app to confirm disconnection.",
        ),
        (
            "关闭未确认：",
            "。请退出应用确认断开。",
            "Closure unconfirmed: ",
            ". Exit the app to confirm disconnection.",
        ),
        ("信令未启用：", "", "Signaling not enabled: ", ""),
        ("文件通道未建立：", "", "File channel not established: ", ""),
        ("文件数据未接收：", "", "File data not received: ", ""),
        (
            "邀请未完成：",
            "。不会自动重复发送。",
            "Invitation incomplete: ",
            ". It will not be resent automatically.",
        ),
        (
            "接受前校验失败，尚未提交：",
            "",
            "Verification before acceptance failed; not submitted: ",
            "",
        ),
        (
            "接受结果未确认：",
            "。不会自动重复提交，请重新连接后核对邀请状态。",
            "Acceptance result unconfirmed: ",
            ". No automatic resubmission. Reconnect and check invitation status.",
        ),
        (
            "拒绝未确认：",
            "。不会自动重复提交。",
            "Decline unconfirmed: ",
            ". No automatic resubmission.",
        ),
        (
            "邀请协商已停止：",
            "",
            "Invitation negotiation stopped: ",
            "",
        ),
        ("邀请列表不可用：", "", "Invitation list unavailable: ", ""),
        ("连接状态：", "", "Connection state: ", ""),
        ("连接状态 ", "", "Connection state: ", ""),
        ("无法接收文件：", "", "Could not receive file: ", ""),
        ("文件传输失败：", "", "File transfer failed: ", ""),
        ("无法选择文件：", "", "Could not choose file: ", ""),
        (
            "无法选择保存位置：",
            "",
            "Could not choose save location: ",
            "",
        ),
        (
            "导出失败（应用内副本仍保留）：",
            "",
            "Export failed (app copy retained): ",
            "",
        ),
        ("文件协议处理失败：", "", "File protocol failed: ", ""),
        ("文件操作未完成：", "", "File action incomplete: ", ""),
        ("网络关闭未确认：", "", "Network closure unconfirmed: ", ""),
        ("媒体停止未确认：", "", "Media stop unconfirmed: ", ""),
        (
            "导入缓存清理失败：",
            "",
            "Import cache cleanup failed: ",
            "",
        ),
        (
            "",
            "。尚未提交接受，请检查网络，邀请仍在列表时可再次点击接受。",
            "",
            ". Acceptance was not submitted. Check your connection; if the invitation is still listed, you can accept again.",
        ),
    ] {
        if let Some(inner) = original
            .strip_prefix(zh_prefix)
            .and_then(|s| s.strip_suffix(zh_suffix))
            && !inner.is_empty()
        {
            // Its detail was flattened into a string. No longer know
            // whether that detail is a local status or external raw text.
            return format!("{en_prefix}{inner}{en_suffix}");
        }
    }
    for (sep, en) in [
        (
            " 本地旧聊天已关闭；远端结束状态未确认：",
            " Local old chat closed; remote closure unconfirmed: ",
        ),
        (
            "。本地旧聊天已关闭；远端结束状态未确认：",
            ". Local old chat closed; remote closure unconfirmed: ",
        ),
        (
            " 本地通道已关闭；远端结束状态未确认：",
            " Local channel closed; remote closure unconfirmed: ",
        ),
        (" 聊天关闭未确认：", " Chat closure unconfirmed: "),
    ] {
        if let Some((before, after)) = original.split_once(sep) {
            return format!("{before}{en}{after}");
        }
    }
    if let Some(before) = original.strip_suffix(" 未确认送达的消息请与对方核实后重发。")
    {
        for (retry, en) in [
            (
                " 请重新连接并邀请对方。",
                " Reconnect and invite the other person again.",
            ),
            (
                " 若直连失败，请双方选择“使用会议中继”后重新邀请。",
                " If direct connection fails, both people should select Use meeting relay and invite again.",
            ),
        ] {
            if let Some(reason) = before.strip_suffix(retry) {
                return format!(
                    "{reason}{en} Check delivery with the other person before resending unconfirmed messages."
                );
            }
        }
    }
    original.to_owned()
}

#[allow(dead_code)]
pub(crate) fn a11y(
    zh: &'static str,
    en: &'static str,
) -> impl Fn() -> Option<SharedString> + Copy + 'static {
    let localized = label(zh, en);
    move || Some(SharedString::from(localized()))
}
pub(crate) fn known_a11y(zh: &'static str) -> impl Fn() -> Option<SharedString> + Copy + 'static {
    let localized = known_label(zh);
    move || Some(SharedString::from(localized()))
}

#[cfg(test)]
pub(crate) fn test_chinese_config(root: nsh_engine::Root) -> nsh_engine::EngineConfig {
    test_host_config(root, false)
}

#[cfg(test)]
pub(crate) fn test_host_config(root: nsh_engine::Root, english: bool) -> nsh_engine::EngineConfig {
    let mut config = nsh_engine::EngineConfig::new(root);
    let locale = nsh_core::platform::Locale::parse(if english { "en-US" } else { "zh-CN" })
        .expect("fixture locale");
    config.environment.locale = locale;
    config.pinned.locale = Some(locale);
    config
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn english_known_diagnostics_preserve_unrecognized_original_and_keychain_prompts() {
        assert_eq!(
            display_status(true, "服务返回 HTTP 403；未建立或扩大访问权限"),
            "Service returned HTTP 403; access was not granted or expanded"
        );
        assert_eq!(
            display_status(true, "登录未完成：unknown future service 原始诊断"),
            "Sign-in incomplete: unknown future service 原始诊断"
        );
        assert_eq!(
            display_status(false, "登录未完成：unknown future service 原始诊断"),
            "登录未完成：unknown future service 原始诊断"
        );
        assert_eq!(
            display_status(true, "unrecognized 原始诊断"),
            "unrecognized 原始诊断"
        );
        // Raw diagnostics may equal a translated static navigation/control
        // label by coincidence. Even inside a recognized app-generated
        // failure wrapper the raw value must remain unchanged.
        for raw in [
            "设置",
            "文件",
            "消息",
            "通讯录",
            "选择文件",
            "关闭",
            "管理员",
            "确认发送",
        ] {
            assert_ne!(known_for(true, raw), raw);
            assert_eq!(display_status(true, raw), raw);
            assert_eq!(
                display_status(true, &format!("失败：{raw}")),
                format!("Failed: {raw}")
            );
            assert_eq!(
                display_status(true, &format!("登录未完成：{raw}")),
                format!("Sign-in incomplete: {raw}")
            );
        }
        assert_eq!(
            display_status(true, "失败：连接码过长"),
            "Failed: 连接码过长"
        );
        for raw in [
            "设置",
            "连接码过长",
            "未能读取通讯录，请重试。",
            "客户名：文件",
        ] {
            for (zh, en) in [
                (
                    format!("登录未完成：{raw}"),
                    format!("Sign-in incomplete: {raw}"),
                ),
                (
                    format!("文件传输失败：{raw}"),
                    format!("File transfer failed: {raw}"),
                ),
                (
                    format!("聊天关闭未确认：{raw}。请退出应用确认断开。"),
                    format!(
                        "Chat closure unconfirmed: {raw}. Exit the app to confirm disconnection."
                    ),
                ),
            ] {
                assert_eq!(display_status(false, &zh), zh);
                assert_eq!(display_status(true, &zh), en);
            }
            let original = format!("设置 本地通道已关闭；远端结束状态未确认：{raw}");
            assert_eq!(
                display_status(true, &original),
                format!("设置 Local channel closed; remote closure unconfirmed: {raw}")
            );
        }
        assert_eq!(
            display_status(true, "未能读取通讯录，请重试。"),
            "Could not load contacts. Try again."
        );
        assert_eq!(
            display_status(true, "当前成员或会话不可用，读取权限未确认。"),
            "Member or conversation unavailable; read access is unconfirmed."
        );
        for (zh, en) in KEYCHAIN_COPY {
            assert_eq!(display_status(true, zh), en);
            assert_eq!(display_status(false, en), zh);
        }
    }

    #[test]
    fn english_locale_has_exact_language_subtag() {
        for tag in ["en", "en-US", "en-GB", "EN_us"] {
            assert!(host_english(tag));
        }
        for tag in [
            "zh", "zh-CN", "zh-Hant", "de-DE", "fr", "C", "english", "enochian",
        ] {
            assert!(!host_english(tag));
        }
        assert_eq!(select(false, "关闭", "Close"), "关闭");
        assert_eq!(select(true, "关闭", "Close"), "Close");
    }
    #[test]
    fn manual_choice_is_reactive_and_does_not_replace_mounted_state() {
        use nsh_core::element::reactive::{Runtime, create_root};
        let runtime = Runtime::default();
        let _entered = runtime.enter();
        let (root, (language, child_label, draft, token)) = create_root(|| {
            install_with_override(Some(false));
            let language = current();
            let draft = signal("用户输入".to_owned());
            let token = signal(7u32);
            let child_label = computed(label("消息", "Messages"));
            (language, child_label, draft, token)
        });
        assert_eq!(child_label.get_untracked(), "消息");
        language.set(true);
        assert_eq!(child_label.get_untracked(), "Messages");
        assert_eq!(draft.get_untracked(), "用户输入");
        assert_eq!(token.get_untracked(), 7);
        language.set(false);
        assert_eq!(child_label.get_untracked(), "消息");
        root.dispose();
    }
}
