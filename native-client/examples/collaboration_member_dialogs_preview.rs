//! Linux debug-only member and new-conversation design preview.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_contacts/mod.rs"]
pub mod collaboration_contacts;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_member_dialogs/mod.rs"]
pub mod collaboration_member_dialogs;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_contacts_preview/demo.rs"]
mod contacts_demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_member_dialogs_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{
        collaboration_contacts, collaboration_member_dialogs, collaboration_message, contacts_demo,
        demo, message_demo,
    };
    use nsh_core::prelude::*;
    use std::rc::Rc;

    #[component]
    pub fn Preview() -> impl IntoElement {
        let args: Vec<String> = std::env::args().collect();
        let contacts_bg = args.iter().any(|value| value == "--contacts");
        let empty_search = args.iter().any(|value| value == "--empty-search");
        let (messages, people) = demo::initial(false);
        let scope = messages.scope.clone();
        let directory_scope = people.scope.clone();
        let messages = signal(messages);
        let people = signal(people);
        let dialog = signal(None::<collaboration_member_dialogs::model::DialogData>);

        let contact_dispatch = Rc::new(move |intent| {
            let before_people = people.get_untracked();
            let before_dialog = dialog.get_untracked();
            let mut next_people = before_people.clone();
            let mut next_dialog = before_dialog.clone();
            demo::route_contact(
                &messages.get_untracked(),
                &mut next_people,
                &mut next_dialog,
                intent,
            );
            if before_people != next_people {
                people.set(next_people);
            }
            if before_dialog != next_dialog {
                dialog.set(next_dialog);
            }
        });
        let message_dispatch = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_dialog = dialog.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_dialog = before_dialog.clone();
            demo::route_message(
                &mut next_messages,
                &people.get_untracked(),
                &mut next_dialog,
                intent,
                empty_search.then_some("不存在的示例成员"),
            );
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_dialog != next_dialog {
                dialog.set(next_dialog);
            }
        });
        let dialog_dispatch = Rc::new(move |intent| {
            let before = dialog.get_untracked();
            let mut next = before.clone();
            demo::handle(
                &messages.get_untracked(),
                &people.get_untracked(),
                &mut next,
                intent,
            );
            if before != next {
                dialog.set(next);
            }
        });
        let contacts_ui = collaboration_contacts::Presentation::new(
            people,
            contact_dispatch,
            contacts_demo::asset,
        );
        let message_ui = collaboration_message::Presentation::new(
            messages,
            message_dispatch,
            message_demo::asset,
        );
        let dialog_ui = collaboration_member_dialogs::Presentation::new(
            dialog,
            scope,
            directory_scope,
            dialog_dispatch,
            contacts_demo::asset,
        );
        view()
            .flex_1()
            .child(
                when(
                    move || contacts_bg,
                    move || collaboration_contacts::screen(contacts_ui.clone()),
                )
                .otherwise(move || collaboration_message::screen(message_ui.clone())),
            )
            .child(collaboration_member_dialogs::screen(dialog_ui))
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
            title: "吉吉成员弹层 · 设计预览（非生产）".into(),
            app_id: "local.jiji.member-dialogs-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("成员资料与新建会话设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
