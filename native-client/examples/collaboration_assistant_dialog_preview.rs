//! Linux debug-only fixture for the actual native D10 availability dialog.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
fn main() -> impl std::process::Termination {
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 790),
        Some(pair) if pair[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationAssistantDialogFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉问问吉吉 · 正式夹具（非生产）".into(),
            app_id: "local.jiji.assistant-formal-fixture".into(),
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
    eprintln!("问问吉吉正式夹具只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
