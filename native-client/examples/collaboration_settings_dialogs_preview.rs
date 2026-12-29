//! Linux debug-only settings and diagnostics design preview.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_settings_dialogs/mod.rs"]
pub mod collaboration_settings_dialogs;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_settings_dialogs_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{collaboration_message, collaboration_settings_dialogs, demo, message_demo};
    use nsh_core::prelude::*;
    use std::rc::Rc;

    #[component]
    pub fn Preview() -> impl IntoElement {
        let mobile = std::env::args().any(|value| value == "360x800");
        let messages = signal(message_demo::data(!mobile));
        let page = signal(None::<collaboration_settings_dialogs::model::Page>);
        let dispatch_message = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_page = page.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_page = before_page;
            demo::route(&mut next_messages, &mut next_page, intent);
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_page != next_page {
                page.set(next_page);
            }
        });
        let dispatch_settings = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_page = page.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_page = before_page;
            demo::handle(&mut next_messages, &mut next_page, intent);
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_page != next_page {
                page.set(next_page);
            }
        });
        let message_ui = collaboration_message::Presentation::new(
            messages,
            dispatch_message,
            message_demo::asset,
        );
        let settings_ui =
            collaboration_settings_dialogs::Presentation::new(messages, page, dispatch_settings);
        view()
            .flex_1()
            .child(collaboration_message::screen(message_ui))
            .child(collaboration_settings_dialogs::screen(settings_ui))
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
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<preview::Preview>()),
        nsh_platform_linux::AppOptions {
            title: "吉吉设置弹层 · 设计预览（非生产）".into(),
            app_id: "local.jiji.settings-dialogs-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("设置弹层设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
