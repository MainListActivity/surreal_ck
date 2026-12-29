//! Independent Linux debug-only synthetic content-dialog preview.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_content_dialogs/mod.rs"]
pub mod collaboration_content_dialogs;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_content_dialogs_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{collaboration_content_dialogs, collaboration_message, demo, message_demo};
    use nsh_core::prelude::*;
    use std::rc::Rc;

    #[component]
    pub fn Preview() -> impl IntoElement {
        let initial = message_demo::data(true);
        let scope = initial.scope.clone();
        let conversation_id = initial.selected_id.clone().unwrap_or_default();
        let messages = signal(initial);
        let dialog = signal(None::<collaboration_content_dialogs::model::DialogData>);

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
            let before = dialog.get_untracked();
            let mut next = before.clone();
            demo::handle(&messages.get_untracked(), &mut next, intent);
            if before != next {
                dialog.set(next);
            }
        });

        let message_ui = collaboration_message::Presentation::new(
            messages,
            dispatch_message,
            message_demo::asset,
        );
        let dialog_ui = collaboration_content_dialogs::Presentation::new(
            dialog,
            scope,
            conversation_id,
            dispatch_dialog,
            message_demo::asset,
        );
        view()
            .flex_1()
            .child(collaboration_message::screen(message_ui))
            .child(collaboration_content_dialogs::screen(dialog_ui))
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
            title: "吉吉内容弹层 · 设计预览（非生产）".into(),
            app_id: "local.jiji.content-dialogs-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("内容弹层设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
