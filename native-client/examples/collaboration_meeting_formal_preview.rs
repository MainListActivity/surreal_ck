//! Linux debug-only native meeting UI fixture. No identity, media commands,
//! network or real meetings are started by this independent entry.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
fn main() -> impl std::process::Termination {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--first-chat-meeting") {
        // Only this isolated fixture: report the actual SDK image decoder's
        // warnings. Successful image Load events are not instrumented.
        if let Err(error) = env_logger::Builder::new()
            .parse_filters("nsh_platform_linux::image=warn")
            .try_init()
        {
            eprintln!("navigation-diagnostic: image warning logger not installed: {error}");
        }
    }
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 790),
        Some(pair) if pair[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationMeetingFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉会议 · 正式夹具（非生产）".into(),
            app_id: "local.jiji.meeting-formal-fixture".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("会议正式夹具只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
