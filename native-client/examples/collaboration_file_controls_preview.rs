//! Real Linux X11 file controls of the explicitly synthetic layout.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
fn main() -> impl std::process::Termination {
    assert!(std::env::args().any(|arg| arg == "--file-controls-fixture"));
    assert!(std::env::args().any(|arg| arg == "--low-window-fixture"));
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationFileControlsFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉文件控件 · 合成隔离".into(),
            app_id: "local.jiji.file-controls-fixture".into(),
            size: (1180, 760),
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
    std::process::ExitCode::FAILURE
}
