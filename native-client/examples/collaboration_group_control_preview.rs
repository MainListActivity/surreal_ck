//! Actual Linux native group/2 UI with an explicitly isolated fixture actor.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
fn main() -> impl std::process::Termination {
    assert!(std::env::args().any(|arg| arg == "--group-control-fixture"));
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationGroupControlFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉在线群聊 · Group control fixture".into(),
            app_id: "local.jiji.group-control-fixture".into(),
            size: (1180, 760),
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
