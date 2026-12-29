//! A Linux NSH development-only host. Never registered by the production app.
//! Run with --features desktop --example collaboration_message_preview -- --size 1440x900.

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use std::rc::Rc;

    use nsh_core::prelude::*;

    use crate::{collaboration_message, demo};

    #[component]
    pub fn Preview() -> impl IntoElement {
        let initial = demo::data(!std::env::args().any(|arg| arg == "--list"));
        let data = signal(initial);
        collaboration_message::screen(collaboration_message::Presentation {
            data,
            dispatch: Rc::new(move |intent| data.update(|state| demo::handle(state, intent))),
            resolve_asset: demo::asset,
        })
    }
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
fn main() -> impl std::process::Termination {
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|pair| pair[0] == "--size") {
        Some(pair) if pair[1] == "1024x768" => (1024, 768),
        Some(pair) if pair[1] == "360x800" => (360, 800),
        _ => (1440, 900),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<preview::Preview>()),
        nsh_platform_linux::AppOptions {
            title: "吉吉消息 · 设计预览（非生产）".into(),
            app_id: "local.jiji.message-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("消息设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
