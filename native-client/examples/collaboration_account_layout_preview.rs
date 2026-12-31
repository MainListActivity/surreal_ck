//! Linux native renderer of the actual isolated account panel. No real account.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
fn main() -> impl std::process::Termination {
    assert!(std::env::args().any(|arg| arg == "--account-visual-fixture"));
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationAccountLayoutFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉账号面板 · 合成隔离".into(),
            app_id: "local.jiji.account-layout-fixture".into(),
            size: (1100, 760),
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
    std::process::ExitCode::FAILURE
}
