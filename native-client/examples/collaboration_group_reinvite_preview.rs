//! Presentation-only preview; nothing is sent even after an explicit fixture click.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
fn main() -> impl std::process::Termination {
    assert!(std::env::args().any(|a| a == "--group-reinvite-fixture"));
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationGroupReinviteFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉群邀请 · Group reinvite fixture".into(),
            app_id: "local.jiji.group-reinvite-fixture".into(),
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
