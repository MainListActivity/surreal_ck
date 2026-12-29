//! Independent Linux debug-only synthetic assistant dialog.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_assistant_dialog/mod.rs"]
pub mod collaboration_assistant_dialog;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_assistant_dialog_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{collaboration_assistant_dialog, collaboration_message, demo, message_demo};
    use nsh_core::prelude::*;
    use std::rc::Rc;

    #[component]
    pub fn Preview() -> impl IntoElement {
        let initial = message_demo::data(true);
        let scope = initial.scope.clone();
        let conversation = initial.selected_id.clone().unwrap_or_default();
        let messages = signal(initial);
        let dialog = signal(None::<collaboration_assistant_dialog::model::DialogData>);
        let dispatch_message = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_dialog = dialog.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_dialog = before_dialog.clone();
            demo::route(&mut next_messages, &mut next_dialog, intent);
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_dialog != next_dialog {
                dialog.set(next_dialog);
            }
        });
        let dispatch_dialog = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_dialog = dialog.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_dialog = before_dialog.clone();
            demo::handle(&mut next_messages, &mut next_dialog, intent);
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_dialog != next_dialog {
                dialog.set(next_dialog);
            }
        });
        let message_ui = collaboration_message::Presentation::new(
            messages,
            dispatch_message,
            message_demo::asset,
        );
        let dialog_ui = collaboration_assistant_dialog::Presentation::new(
            dialog,
            scope,
            conversation,
            dispatch_dialog,
        );
        view()
            .flex_1()
            .child(collaboration_message::screen(message_ui))
            .child(collaboration_assistant_dialog::screen(dialog_ui))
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
            title: "吉吉问问吉吉 · 设计预览（非生产）".into(),
            app_id: "local.jiji.assistant-dialog-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("问问吉吉设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
