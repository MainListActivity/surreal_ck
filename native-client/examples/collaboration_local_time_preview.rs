//! Actual native time surfaces, with only explicitly synthetic confirmed data.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
fn main() -> impl std::process::Termination {
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
            nsh_app_native_client::CollaborationLocalTimeFixture,
        >()),
        nsh_platform_linux::AppOptions {
            title: "吉吉本地时间 · 合成隔离".into(),
            app_id: "local.jiji.local-time-fixture".into(),
            size: (1440, 922),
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
