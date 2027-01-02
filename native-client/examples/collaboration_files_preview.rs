//! A Linux NSH development-only host. Never registered by the production app.
//! Run with --features desktop --example collaboration_files_preview -- --size 1440x900.

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub use nsh_app_native_client::{locale_label_probe, low_window_probe};
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/lang.rs"]
#[allow(dead_code)]
mod lang;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub use nsh_app_native_client::local_time;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_files/mod.rs"]
pub mod collaboration_files;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_files_preview/demo.rs"]
mod demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use std::rc::Rc;

    use nsh_core::prelude::*;

    use crate::{collaboration_files, demo};

    #[component]
    pub fn Preview() -> impl IntoElement {
        crate::lang::install_fixture();
        let data = signal(demo::data());
        collaboration_files::screen(collaboration_files::Presentation::new(
            data,
            Rc::new(move |intent| data.update(|state| demo::handle(state, intent))),
            demo::asset,
        ))
    }
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
fn main() -> impl std::process::Termination {
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 790),
        Some(pair) if pair[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    let root = if args.iter().any(|arg| arg == "--formal-fixture") {
        nsh_platform_linux::Root::of::<nsh_app_native_client::CollaborationFilesFixture>()
    } else {
        nsh_platform_linux::Root::of::<preview::Preview>()
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(root),
        nsh_platform_linux::AppOptions {
            title: "吉吉文件 · 设计预览（非生产）".into(),
            app_id: "local.jiji.files-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("文件设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
