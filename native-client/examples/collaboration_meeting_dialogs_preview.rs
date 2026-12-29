//! Independent Linux debug-only synthetic meeting dialog preview.
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_meeting/mod.rs"]
pub mod collaboration_meeting;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "../src/collaboration_meeting_dialogs/mod.rs"]
pub mod collaboration_meeting_dialogs;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_meeting_dialogs_preview/demo.rs"]
mod demo;
#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
#[path = "collaboration_meeting_preview/demo.rs"]
mod meeting_demo;

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
mod preview {
    use crate::{collaboration_meeting, collaboration_meeting_dialogs, demo, meeting_demo};
    use nsh_core::prelude::*;
    use std::rc::Rc;

    #[component]
    pub fn Preview() -> impl IntoElement {
        let initial = meeting_demo::data();
        let scope = initial.scope.clone();
        let meeting = signal(initial);
        let preview = signal(None::<collaboration_meeting_dialogs::model::PreviewData>);
        let dispatch_entry = Rc::new(move |intent| {
            let before_meeting = meeting.get_untracked();
            let before_preview = preview.get_untracked();
            let mut next_meeting = before_meeting.clone();
            let mut next_preview = before_preview.clone();
            demo::route(&mut next_meeting, &mut next_preview, intent);
            if before_meeting != next_meeting {
                meeting.set(next_meeting);
            }
            if before_preview != next_preview {
                preview.set(next_preview);
            }
        });
        let dispatch_preview = Rc::new(move |intent| {
            let before = preview.get_untracked();
            let mut next = before.clone();
            demo::handle(&meeting.get_untracked(), &mut next, intent);
            if before != next {
                preview.set(next);
            }
        });
        let meeting_ui =
            collaboration_meeting::Presentation::new(meeting, dispatch_entry, meeting_demo::asset);
        let preview_ui = collaboration_meeting_dialogs::Presentation::new(
            preview,
            scope,
            dispatch_preview,
            meeting_demo::asset,
        );
        view()
            .flex_1()
            .child(collaboration_meeting::screen(meeting_ui))
            .child(collaboration_meeting_dialogs::screen(preview_ui))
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
            title: "吉吉会前弹层 · 设计预览（非生产）".into(),
            app_id: "local.jiji.meeting-dialogs-design-preview".into(),
            size,
            ..Default::default()
        },
    )
}

#[cfg(not(all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn main() -> std::process::ExitCode {
    eprintln!("会前检查与会议设计预览只在 Linux 开发构建中可用。");
    std::process::ExitCode::FAILURE
}
