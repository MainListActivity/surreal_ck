//! Native Linux debug-only side-panel preview using the accepted message components.

// Standalone previews never use an installed profile.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/lang.rs"]
#[allow(dead_code)]
mod lang;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod startup {
    pub fn private_data_dir() -> Option<std::path::PathBuf> {
        None
    }
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub use nsh_app_native_client::local_time;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub use nsh_app_native_client::{locale_control_probe, locale_label_probe, low_window_probe};
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_message/mod.rs"]
pub mod collaboration_message;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_panels/mod.rs"]
pub mod collaboration_panels;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_message_preview/demo.rs"]
mod message_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_panels_preview/demo.rs"]
mod demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use std::rc::Rc;

    use nsh_core::prelude::*;

    use crate::{collaboration_message, collaboration_panels, demo, message_demo};

    // Resolve the change on ordinary in-memory snapshots before notifying either
    // presentation. Nested reactive writes can rebuild the shell while its
    // outer snapshot is still being mutated.
    fn transition(
        messages: Signal<collaboration_message::model::ScreenData>,
        panel: Signal<collaboration_panels::model::PanelData>,
        change: impl FnOnce(
            &mut collaboration_message::model::ScreenData,
            &mut collaboration_panels::model::PanelData,
        ),
    ) {
        let before_messages = messages.get_untracked();
        let before_panel = panel.get_untracked();
        let mut next_messages = before_messages.clone();
        let mut next_panel = before_panel.clone();
        change(&mut next_messages, &mut next_panel);
        if before_messages != next_messages {
            messages.set(next_messages);
        }
        if before_panel != next_panel {
            panel.set(next_panel);
        }
    }

    #[component]
    pub fn Preview() -> impl IntoElement {
        crate::lang::install_fixture();
        let args: Vec<String> = std::env::args().collect();
        let scene = args
            .windows(2)
            .find(|pair| pair[0] == "--scene")
            .map(|p| p[1].as_str())
            .unwrap_or("details");
        let (messages, panel) = demo::initial(scene);
        let messages = signal(messages);
        let panel = signal(panel);
        let dispatch_message = Rc::new(move |intent| {
            transition(messages, panel, |messages, panel| {
                demo::route_message(messages, panel, intent)
            });
        });
        let dispatch_panel: Rc<dyn Fn(collaboration_panels::model::ScopedIntent)> =
            Rc::new(move |intent| {
                transition(messages, panel, |messages, panel| {
                    demo::handle(messages, panel, intent)
                });
            });
        let message_ui = collaboration_message::Presentation::new(
            messages,
            dispatch_message,
            message_demo::asset,
        );
        collaboration_message::screen_with_panel_slot(
            message_ui,
            move || {
                let state = messages.get();
                let current = panel.get();
                state.mobile_thread
                    && current.scope == state.scope
                    && state.selected_id.as_ref() == Some(&current.conversation_id)
                    && current.kind.is_some()
            },
            move || {
                collaboration_panels::screen(collaboration_panels::Presentation::new(
                    panel,
                    dispatch_panel.clone(),
                    message_demo::asset,
                ))
            },
        )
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
    #[cfg(feature = "experimental-enterprise-signaling")]
    if args.iter().any(|arg| arg == "--formal-fixture") {
        return nsh_platform_linux::run_app(
            nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<
                nsh_app_native_client::CollaborationPanelsFixture,
            >()),
            nsh_platform_linux::AppOptions {
                title: "吉吉会话侧栏 · 正式夹具（非生产）".into(),
                app_id: "local.jiji.panels-formal-fixture".into(),
                size,
                ..Default::default()
            },
        );
    }
    nsh_platform_linux::run_app(
        nsh_platform_linux::AppSource::Rust(nsh_platform_linux::Root::of::<preview::Preview>()),
        nsh_platform_linux::AppOptions {
            title: "吉吉会话侧栏 · 设计预览（非生产）".into(),
            app_id: "local.jiji.panels-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("会话侧栏设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
