#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
//! 交互设计专用入口。与生产 App 使用不同的应用 ID，不读正式会话。
#[cfg(target_os = "linux")]
use nsh_platform_linux as platform;
#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

fn main() -> impl std::process::Termination {
    platform::run_app(
        platform::AppSource::Rust(platform::Root::of::<jiji_preview::App>()),
        platform::AppOptions {
            title: "吉吉 · 团队协作（交互预览）".to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            app_id: "top.maplayer.collaboration.preview".to_owned(),
            // Keep the composer above the taskbar on 1024 × 768 Windows desktops.
            size: if cfg!(target_os = "windows") {
                (980, 640)
            } else {
                (1366, 900)
            },
            ..Default::default()
        },
    )
}
