use nsh_engine::{EngineConfig, Root};
use nsh_testing::Headless;

fn chinese_config(root: Root) -> EngineConfig {
    let mut config = EngineConfig::new(root);
    let locale = nsh_core::platform::Locale::parse("zh-CN").expect("fixture locale");
    config.environment.locale = locale;
    config.pinned.locale = Some(locale);
    config
}
#[cfg(any(
    not(feature = "github-manual-updates"),
    feature = "macos-auto-update",
    feature = "windows-auto-update",
    feature = "android-auto-update"
))]
#[test]
fn production_entry_fails_closed() -> Result<(), String> {
    let mut app =
        Headless::start(chinese_config(Root::of::<nsh_app_native_client::App>())).unwrap();
    app.wait_for("尚未配置可信更新服务，暂不能打开应用。")?;
    assert!(!app.shows(SEARCH));
    assert!(!app.shows("创建邀请"));
    Ok(())
}
const APP_TITLE: &str = "吉吉 · 团队协同";
const SEARCH: &str = "搜索成员或消息";
const OFFLINE: &str = "未连接";
const PREVIEW_LABEL: &str = "实验预览版 · 非正式发布，功能仍在验证，请勿用于正式工作";

fn collaboration(width: f32, height: f32) -> Result<Headless, String> {
    use nsh_core::prelude::{Size, px};
    let mut app = Headless::start(chinese_config(Root::of::<
        nsh_app_native_client::Collaboration,
    >()))
    .unwrap();
    app.set_viewport(Size::new(px(width), px(height)))?;
    app.wait_for(SEARCH)?;
    Ok(app)
}

fn open_diagnostics(app: &mut Headless) -> Result<(), String> {
    app.press("设置")?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    scroll_to(app, "打开开发者诊断")?;
    app.press("打开开发者诊断")?;
    scroll_top(app);
    app.wait_for("开发者诊断 · 手动直连")
}

/// 首屏只承载产品主路径；手动 P2P、连接码、STUN/TURN、指纹、更新和媒体/文件调试不在首屏。
const DEBUG_ONLY: &[&str] = &[
    "创建邀请",
    "复制连接码",
    "接受邀请并生成应答",
    "应用对方应答",
    "查看连接指纹",
    "高级连接设置：P2P 优先，TURN 仅手动备选",
    "改用 TURN 中继创建新邀请",
    "软件更新",
    "检查更新",
    "开发者诊断 · 手动直连",
    "原生媒体",
];

#[test]
fn collaboration_starts_offline() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.wait_for(OFFLINE)?;
    assert!(!app.shows("已连接 · P2P"));
    assert!(!app.shows("已连接"));
    Ok(())
}

#[cfg(all(target_os = "linux", feature = "experimental-native-roster-sfu"))]
#[test]
fn roster_has_guest_entry_without_login_but_no_host_or_mic_controls() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.press("会议")?;
    scroll_to(&mut app, "名册核验大会")?;
    scroll_to(&mut app, "核验并加入")?;
    assert!(app.press("核验并加入").is_err());
    assert!(!app.shows("主持名册大会"));
    assert!(!app.shows("已获准发言 · 开启麦克风"));
    Ok(())
}

#[test]
fn first_screen_shows_message_chrome_and_honest_empty_state() -> Result<(), String> {
    for (width, height) in [(480.0, 800.0), (1100.0, 760.0)] {
        let mut app = collaboration(width, height)?;
        app.wait_for("搜索成员或消息")?;
        app.wait_for("全部")?;
        app.wait_for("未读")?;
        app.wait_for("群聊")?;
        app.wait_for("还没有团队会话")?;
        app.wait_for("企业登录暂不可用。")?;
        app.wait_for("选择一个会话开始聊天")?;
        app.wait_for("聊天记录只保留到关闭应用为止。")?;
        // 首屏不再复述工程约束。
        for engineering in ["不会模拟登录", "不会生成示例联系人或聊天记录。"] {
            assert!(!app.screen().texts().join("\n").contains(engineering));
        }
        assert!(app.screen().matches("text:输入消息，Enter 发送")?);
        for hidden in DEBUG_ONLY {
            assert!(!app.shows(hidden), "首屏不应显示调试入口：{hidden}");
        }
        // 未接入的会议能力不在消息页渲染为可用入口。
        for missing in ["发起会议", "加入会议", "共享屏幕", "开始共享"] {
            assert!(!app.shows(missing), "{missing} 不应出现在消息首屏");
            assert!(!app.screen().matches(&format!("role:button[{missing}]"))?);
        }
        assert!(!app.shows("正在共享"));
        assert!(!app.shows("5 人在线"));
        assert!(
            !app.shows("停止全部媒体"),
            "未连接且没有媒体时不在首屏常驻停止按钮"
        );
        if cfg!(manual_update_preview) {
            assert!(
                !app.shows(PREVIEW_LABEL),
                "完整预览说明不应在消息页做成通栏横幅"
            );
        }
    }
    let app = collaboration(1100.0, 760.0)?;
    assert!(
        app.screen().matches("id:conversation-heading")?,
        "宽窗口显示会话栏标题「消息」"
    );
    Ok(())
}

#[test]
fn offline_send_is_disabled_and_never_fakes_success() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.type_text("text:输入消息，Enter 发送", "你好\n")?;
    assert!(app.press("发送消息").is_err(), "离线时发送按钮必须禁用");
    let texts = app.screen().texts().join("\n");
    assert!(
        !texts.contains("我（"),
        "离线时不应产生任何已发送/发送中的消息"
    );
    assert!(!texts.contains("已送出"));
    app.wait_for(OFFLINE)?;
    Ok(())
}

#[test]
fn settings_and_diagnostics_hold_security_tools() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.press("设置")?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    app.wait_for(APP_TITLE)?;
    assert!(!app.shows("搜索成员或消息"), "设置页不应残留消息会话栏");
    assert!(!app.shows("消息列表"));
    assert!(!app.shows("创建邀请"), "设置页本身不展开手动 P2P");
    open_diagnostics(&mut app)?;
    for tool in ["创建邀请", "复制连接码", "查看连接指纹"] {
        scroll_to(&mut app, tool)?;
    }
    scroll_to(&mut app, "高级连接设置：P2P 优先，TURN 仅手动备选")?;
    scroll_top(&mut app);
    app.press("返回设置")?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    app.press("消息")?;
    app.wait_for("搜索成员或消息")?;
    assert!(!app.shows("创建邀请"));
    Ok(())
}

#[test]
fn conversation_heading_is_not_stuck_on_settings() -> Result<(), String> {
    let mut app = collaboration(1100.0, 760.0)?;
    app.wait_for("搜索成员或消息")?;
    app.press("设置")?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    assert!(!app.shows("搜索成员或消息"));
    assert!(!app.shows("消息列表"));
    assert!(app.shows("设置"));
    app.press("消息")?;
    app.wait_for("搜索成员或消息")?;
    Ok(())
}

#[test]
fn window_resize_keeps_navigation_usable() -> Result<(), String> {
    use nsh_core::prelude::{Size, px};
    let mut app = collaboration(1100.0, 760.0)?;
    app.press("设置")?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    app.set_viewport(Size::new(px(360.0), px(560.0)))?;
    app.wait_for(concat!("当前版本：", env!("CARGO_PKG_VERSION")))?;
    app.press("消息")?;
    app.wait_for("搜索成员或消息")?;
    app.set_viewport(Size::new(px(1280.0), px(800.0)))?;
    app.wait_for("搜索成员或消息")?;
    Ok(())
}

#[test]
fn preview_label_matches_build_channel() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    assert!(!app.shows(PREVIEW_LABEL));
    if cfg!(manual_update_preview) {
        app.press("设置")?;
        app.wait_for(PREVIEW_LABEL)?;
    } else {
        assert!(!app.shows(PREVIEW_LABEL));
    }
    Ok(())
}

#[test]
fn enterprise_login_without_configuration_never_claims_success() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.press("设置")?;
    app.press("管理账号与工作区")?;
    app.wait_for("此版本暂不支持企业登录。")?;
    assert!(!app.shows("已验证登录"));
    Ok(())
}

#[test]
fn opening_media_settings_does_not_enable_capture_or_playback() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    assert!(!app.shows("原生媒体"), "媒体调试不在首屏");
    open_diagnostics(&mut app)?;
    scroll_to(&mut app, "原生媒体")?;
    app.wait_for("麦克风 · 未启用")?;
    app.wait_for("摄像头 · 未启用")?;
    app.wait_for("屏幕共享 · 未启用")?;
    app.press("展开/收起媒体设备与接收设置")?;
    scroll_to(&mut app, "允许远端音频")?;
    if !cfg!(target_os = "macos") || cfg!(feature = "experimental-macos-video") {
        scroll_to(&mut app, "允许远端视频")?;
    }
    app.wait_for("麦克风 · 未启用")?;
    assert!(!app.shows("停止全部媒体"));
    assert!(!app.shows("已收到真实解码帧"));
    Ok(())
}

fn scroll_top(app: &mut Headless) {
    for _ in 0..40 {
        if app
            .scroll("id:conversation-scroll", nsh_core::prelude::px(-180.0))
            .is_err()
        {
            break;
        }
    }
}

fn scroll_to(app: &mut Headless, text: &str) -> Result<(), String> {
    for _ in 0..12 {
        if app.shows(text) {
            return Ok(());
        }
        if app
            .scroll("id:conversation-scroll", nsh_core::prelude::px(180.0))
            .is_err()
        {
            break;
        }
    }
    app.wait_for(text)
}

#[cfg(not(manual_update_preview))]
#[test]
fn update_gate_can_scroll_and_retry_in_a_small_window() -> Result<(), String> {
    use nsh_core::prelude::{Size, px};
    let mut app =
        Headless::start(chinese_config(Root::of::<nsh_app_native_client::App>())).unwrap();
    app.set_viewport(Size::new(px(240.0), px(120.0)))?;
    app.wait_for("尚未配置可信更新服务，暂不能打开应用。")?;
    app.scroll("id:update-scroll", px(300.0))?;
    app.wait_for("更新完成前不可进入协作空间。")?;
    app.press("重新检查更新")?;
    app.wait_for("尚未配置可信更新服务，暂不能打开应用。")?;
    assert!(!app.shows("创建邀请"));
    app.scroll("id:update-scroll", px(-300.0))?;
    app.wait_for("吉吉 · 安全更新")?;
    app.set_viewport(Size::new(px(1100.0), px(760.0)))?;
    app.wait_for("重新检查更新")?;
    assert!(!app.shows("创建邀请"));
    Ok(())
}

#[test]
fn folding_enterprise_settings_keeps_unconfigured_login_offline() -> Result<(), String> {
    let mut app = collaboration(480.0, 800.0)?;
    app.press("设置")?;
    eprintln!("account-fold-fixture:settings-pressed");
    for cycle in 1..=2 {
        // A press may return before the native page's next mount batch.
        // Require the actual settings entry rather than retrying navigation.
        app.wait_for("管理账号与工作区")?;
        eprintln!("account-fold-fixture:{cycle}:settings-entry-visible");
        app.press("管理账号与工作区")?;
        app.wait_for("此版本暂不支持企业登录。")?;
        app.wait_for("关闭账号面板")?;
        eprintln!("account-fold-fixture:{cycle}:unconfigured-account-open");
        app.press_key("escape")?;
        app.wait_for_gone("关闭账号面板", std::time::Duration::from_secs(5))?;
        app.wait_for("管理账号与工作区")?;
        eprintln!("account-fold-fixture:{cycle}:account-closed-settings-visible");
    }
    assert!(!app.shows("已验证登录"));
    assert!(!app.shows("采集已启动，向当前对端发送已启用"));
    Ok(())
}

#[test]
fn meeting_page_is_reachable_and_does_not_claim_a_live_session() -> Result<(), String> {
    let mut app = collaboration(1100.0, 760.0)?;
    app.press("会议")?;
    app.wait_for("在浏览器打开工作区会议")?;
    assert!(app.press("在浏览器打开工作区会议").is_err());
    #[cfg(feature = "experimental-enterprise-meeting")]
    app.wait_for("本机当前未加入会议；工作区进行中会议列表暂未开放。")?;
    #[cfg(not(feature = "experimental-enterprise-meeting"))]
    app.wait_for("企业会议暂不可用。")?;
    assert!(app.press("立即开会").is_err(), "会议能力接入前不能开始会议");
    assert!(app.press("加入").is_err(), "会议能力接入前不能加入会议");
    for missing in [
        "正在共享",
        "停止共享",
        "离开会议",
        "创建邀请",
        "软件更新",
        "查看连接指纹",
    ] {
        assert!(!app.shows(missing), "{missing} 不应出现在会议首页");
    }
    app.press("消息")?;
    app.wait_for(SEARCH)?;
    app.wait_for("选择一个会话开始聊天")?;
    Ok(())
}

#[cfg(manual_update_preview)]
#[test]
fn manual_update_preview_opens_and_offers_sources() -> Result<(), String> {
    use nsh_core::prelude::{Size, px};
    let mut app =
        Headless::start(chinese_config(Root::of::<nsh_app_native_client::App>())).unwrap();
    app.set_viewport(Size::new(px(480.0), px(800.0)))?;
    app.wait_for(SEARCH)?;
    assert!(!app.shows("软件更新"), "更新入口不在首屏");
    app.press("设置")?;
    app.wait_for("软件更新")?;
    app.wait_for(PREVIEW_LABEL)?;
    app.wait_for(concat!("本地版本：", env!("CARGO_PKG_VERSION")))?;
    app.wait_for("远端版本：未知（尚未成功检查）")?;
    app.wait_for("安装方式：预览版仅下载并校验，需手动安装；不会自动升级。")?;
    app.wait_for("下载来源")?;
    app.wait_for("label:GitHub，已选中")?;
    // 切换下载来源只是单选，不发起网络请求，也不改变检查结果。
    app.press("label:第三方代理")?;
    app.wait_for("label:第三方代理，已选中")?;
    app.wait_for("label:GitHub")?;
    assert!(!app.shows("label:GitHub，已选中"), "单选只能有一个选中项");
    app.wait_for("尚未检查。点击“检查更新”联网查询 GitHub Release。")?;
    assert!(app.shows("检查更新"));
    assert!(app.press("下载并校验").is_err(), "未检查出新版本前不能下载");
    for forbidden in ["升级成功", "更新成功"] {
        assert!(!app.shows(forbidden));
    }
    Ok(())
}

#[test]
fn files_navigation_uses_the_live_transfer_state() -> Result<(), String> {
    let mut app = collaboration(1366., 900.)?;
    app.press("文件")?;
    app.wait_for("连接会话后可收发文件")?;
    assert!(!app.shows("产品设计组"));
    assert!(!app.shows("吉吉协作主视觉.webp"));
    app.press("消息")?;
    app.wait_for(SEARCH)
}

#[test]
fn resizing_the_live_editor_preserves_offline_draft() -> Result<(), String> {
    let mut app = collaboration(1366., 900.)?;
    app.type_text("text:输入消息，Enter 发送", "离线草稿")?;
    app.press("切换输入框大小")?;
    app.press("切换输入框大小")?;
    app.wait(std::time::Duration::from_millis(310))?;
    assert!(app.press("发送消息").is_err());
    app.wait_for("离线草稿")
}

fn english_host(root: Root) -> EngineConfig {
    let mut config = EngineConfig::new(root);
    let host = nsh_core::platform::Locale::parse("en-US").unwrap();
    config.environment.locale = host;
    config.pinned.locale = Some(host);
    config
}

#[cfg(any(
    not(feature = "github-manual-updates"),
    feature = "macos-auto-update",
    feature = "windows-auto-update",
    feature = "android-auto-update"
))]
#[test]
fn english_host_production_startup_remains_fail_closed() -> Result<(), String> {
    let mut app = Headless::start(english_host(Root::of::<nsh_app_native_client::App>())).unwrap();
    app.wait_for("A trusted update service has not been configured. The app cannot open yet.")?;
    assert!(!app.shows("Search members or messages"));
    assert!(!app.shows("尚未配置可信更新服务，暂不能打开应用。"));
    Ok(())
}

#[test]
fn english_host_shared_shell_navigates_without_manual_group_toggle() -> Result<(), String> {
    use nsh_core::prelude::{Size, px};
    for (width, height) in [(1180., 760.), (800., 560.), (1440., 900.), (390., 844.)] {
        let mut app = Headless::start(english_host(
            Root::of::<nsh_app_native_client::Collaboration>(),
        ))
        .unwrap();
        app.set_viewport(Size::new(px(width), px(height)))?;
        app.wait_for("Search members or messages")?;
        app.wait_for("No team conversations yet")?;
        for (en, zh) in [
            ("Messages", "消息"),
            ("Meetings", "会议"),
            ("Contacts", "通讯录"),
            ("Files", "文件"),
            ("Settings", "设置"),
        ] {
            assert!(
                app.screen().matches(&format!("role:button[{en}]"))?,
                "missing English button {en} at {width}x{height}"
            );
            assert!(
                !app.screen().matches(&format!("role:button[{zh}]"))?,
                "unexpected Chinese navigation {zh}"
            );
        }
        app.press("role:button[Meetings]")?;
        app.wait_for("Open workspace meetings in your browser")?;
        assert!(
            app.press("Open workspace meetings in your browser")
                .is_err()
        );
        app.press("role:button[Contacts]")?;
        app.wait_for("Contacts are unavailable.")?;
        app.press("role:button[Files]")?;
        app.wait_for("Connect to a conversation to send or receive files")?;
        app.press("role:button[Messages]")?;
        app.wait_for("Search members or messages")?;
        app.press("role:button[Settings]")?;
        assert!(!app.screen().matches("role:button[设置]")?);
    }
    Ok(())
}
