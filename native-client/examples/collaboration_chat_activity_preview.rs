//! Actual native message components with explicitly synthetic local authority.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
fn main() -> impl std::process::Termination {
    env_logger::init(); // Only this explicitly synthetic executable traces native input.
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 790),
        Some(pair) if pair[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationChatActivityFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉真实活动与在线群聊 · 合成夹具（非生产）".into(),
            app_id: "local.jiji.chat-activity-fixture".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
)))]
fn main() -> std::process::ExitCode {
    eprintln!("活动夹具只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
