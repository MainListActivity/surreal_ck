//! Runs the Rust application directly on the machine's native backend.

#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
use nsh_platform_linux as platform;
#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
mod desktop_window;

#[cfg(all(
    debug_assertions,
    any(target_os = "linux", target_os = "macos", target_os = "windows")
))]
mod window_policy_fixture {
    use nsh_core::prelude::*;
    #[component]
    pub fn WindowPolicyFixture() -> impl IntoElement {
        effect(move || {
            let size = window();
            eprintln!(
                "window-policy-fixture:client:{:.0}x{:.0}",
                size.width.0, size.height.0
            );
        });
        view()
            .items_center()
            .justify_center()
            .child(text("吉吉窗口尺寸 · 合成隔离"))
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn register_components(components: &platform::Components) {
    #[cfg(target_os = "linux")]
    surreal_ck_native_video_view::linux::register(components);
    #[cfg(all(target_os = "macos", feature = "experimental-macos-video"))]
    surreal_ck_native_video_view::macos::register(components);
    #[cfg(all(target_os = "windows", feature = "experimental-windows-video"))]
    surreal_ck_native_video_view::windows::register(components);
    let _ = components;
    desktop_window::install();
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn main() -> impl std::process::Termination {
    // helper入口必须早于NSH、日志或任何业务初始化；生成runner未接此入口会拒绝更新。
    #[cfg(all(target_os = "windows", feature = "windows-auto-update"))]
    if let Some(result) = surreal_ck_native_updater_platform::windows::dispatch_helper() {
        let code = if result.is_ok() { 0 } else { 1 };
        if let Err(error) = result {
            eprintln!("更新交接失败：{error}");
        }
        std::process::exit(code);
    }
    env_logger::init();
    platform::set_components(register_components);
    let source = platform::AppSource::Rust(platform::Root::of::<nsh_app_native_client::App>());
    #[cfg(debug_assertions)]
    let source = if std::env::args().any(|arg| arg == "--window-policy-fixture") {
        platform::AppSource::Rust(platform::Root::of::<
            window_policy_fixture::WindowPolicyFixture,
        >())
    } else {
        source
    };
    platform::run_app(
        source,
        platform::AppOptions {
            title: desktop_window::TITLE.to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            app_id: "top.maplayer.collaboration".to_owned(),
            size: desktop_window::DEFAULT_SIZE,
            ..Default::default()
        },
    )
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
compile_error!(
    "Run this binary on macOS, Windows or Linux; use the native Rust root with nsh package for Android."
);
