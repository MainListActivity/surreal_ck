//! Linux debug-only synthetic input menu design preview.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_input_menus/mod.rs"]
pub mod collaboration_input_menus;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_input_menus_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{collaboration_input_menus, collaboration_message, demo, message_demo};
    use nsh_core::prelude::*;
    use std::rc::Rc;
    #[component]
    pub fn Preview() -> impl IntoElement {
        let initial = message_demo::data(true);
        let scope = initial.scope.clone();
        let conversation = initial.selected_id.clone().unwrap_or_default();
        let messages = signal(initial);
        let menu = signal(None::<collaboration_input_menus::model::MenuData>);
        let toolbar = element_ref();
        let editor = element_ref();
        let dispatch_message = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_menu = menu.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_menu = before_menu.clone();
            demo::route(&mut next_messages, &mut next_menu, intent);
            demo::trace(&next_messages, &next_menu);
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_menu != next_menu {
                menu.set(next_menu);
            }
        });
        let dispatch_menu = Rc::new(move |intent| {
            let before_messages = messages.get_untracked();
            let before_menu = menu.get_untracked();
            let mut next_messages = before_messages.clone();
            let mut next_menu = before_menu.clone();
            demo::handle(&mut next_messages, &mut next_menu, intent);
            demo::trace(&next_messages, &next_menu);
            let refocus = before_messages != next_messages && next_menu.is_none();
            if before_messages != next_messages {
                messages.set(next_messages);
            }
            if before_menu != next_menu {
                menu.set(next_menu);
            }
            if refocus {
                editor.focus();
            }
        });
        let message_ui = collaboration_message::Presentation::new(
            messages,
            dispatch_message,
            message_demo::asset,
        )
        .with_composer_hooks(collaboration_message::ComposerHooks {
            toolbar,
            editor,
            menu_active: Rc::new(move || menu.get().is_some()),
        });
        let menu_ui = collaboration_input_menus::Presentation::new(
            menu,
            scope,
            conversation,
            toolbar,
            dispatch_menu,
            message_demo::asset,
        );
        view()
            .flex_1()
            .child(collaboration_message::screen(message_ui))
            .child(collaboration_input_menus::screen(menu_ui))
    }
}
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
fn main() -> impl std::process::Termination {
    let args: Vec<String> = std::env::args().collect();
    let size = match args.windows(2).find(|p| p[0] == "--size") {
        Some(p) if p[1] == "1024x768" => (1024, 790),
        Some(p) if p[1] == "360x800" => (360, 822),
        _ => (1440, 922),
    };
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<preview::Preview>()),
        nsh_platform_linux::AppOptions {
            title: "吉吉输入菜单 · 设计预览（非生产）".into(),
            app_id: "local.jiji.input-menus-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}
#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("输入菜单设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
