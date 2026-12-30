//! Actual native formal index UI with a synthetic receipt actor, never login.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
fn main() -> impl std::process::Termination {
    let _profile = nsh_app_native_client::collaboration_message::preview_after_close()
        .expect("isolated preview profile");
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 790),
        Some(pair) if pair[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationConfirmedFileIndexFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉已确认文件索引 · 正式夹具（非生产）".into(),
            app_id: "local.jiji.confirmed-file-index-fixture".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
)))]
fn main() -> std::process::ExitCode {
    eprintln!("确认文件索引夹具仅在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
