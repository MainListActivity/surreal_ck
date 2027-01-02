//! Real presentation adapters in a Linux debug-only, synthetic profile.
//! Uses the platform locale, never an injected English toggle at startup.
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
fn main() -> impl std::process::Termination {
    use nsh_app_native_client as client;
    use nsh_platform_linux::{AppOptions, AppSource, Root, run_app};
    let args: Vec<_> = std::env::args().collect();
    assert!(args.iter().any(|a| a == "--language-from-host"));
    assert!(!args.iter().any(|a| a == "--en"));
    let surface = args
        .iter()
        .find_map(|a| a.strip_prefix("--surface="))
        .expect("surface");
    let root = match surface {
        "shell" => Root::of::<client::CollaborationLocaleShellFixture>(),
        "messages" => Root::of::<client::CollaborationMessageFixture>(),
        "contacts" => Root::of::<client::CollaborationContactsFixture>(),
        "files" => Root::of::<client::CollaborationFilesFixture>(),
        "file-index" => Root::of::<client::CollaborationConfirmedFileIndexFixture>(),
        "file-transfer" => Root::of::<client::CollaborationFileControlsFixture>(),
        "meeting" => Root::of::<client::CollaborationMeetingFixture>(),
        "group" => Root::of::<client::CollaborationGroupControlFixture>(),
        "account" => Root::of::<client::CollaborationAccountLayoutFixture>(),
        "settings" => Root::of::<client::collaboration_settings_dialogs::Fixture>(),
        "panels" => Root::of::<client::CollaborationPanelsFixture>(),
        "member" => Root::of::<client::CollaborationMemberDialogsFixture>(),
        "assistant" => Root::of::<client::CollaborationAssistantDialogFixture>(),
        "activity" => Root::of::<client::CollaborationChatActivityFixture>(),
        _ => panic!("unrecognized isolated presentation"),
    };
    run_app(
        AppSource::Rust(root),
        AppOptions {
            title: "Jiji locale fixture".into(),
            app_id: "local.jiji.locale-fixture".into(),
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
