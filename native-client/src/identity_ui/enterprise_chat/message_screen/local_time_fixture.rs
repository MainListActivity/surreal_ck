//! Fixed synthetic instant through the actual message, history and confirmed
//! file controllers. Never opens identity, peer transport, files or a vault.
use super::*;
use crate::collaboration::history::{files::Row as ConfirmedRow, search::Hit};

const INSTANT: u64 = 1798707480; // 2026-12-31T08:58:00Z

pub(in crate::identity_ui) fn fixture() -> impl IntoElement {
    let instant = std::time::UNIX_EPOCH + std::time::Duration::from_secs(INSTANT);
    let mut source = file_index_fixture_source();
    for row in &mut source.chat.messages {
        row.at = instant;
    }
    source.chat.messages[0].text = "zone 合成时间消息".into();
    let direct = source.chat.direct.clone().unwrap();
    let hit = source.chat.messages[0].clone();
    let state = signal(source);
    let (commands, input) = async_channel::unbounded();
    let counts = signal((0u32, 0u32, 0u32, 0u32));
    spawn(async move {
        while let Ok(command) = input.recv().await {
            match command {
                Command::Chat(7, 4, Action::Search(query, reply)) => {
                    let valid = matches!(&query.target, search::Target::Peer(peer) if peer == &direct.peer)
                        && query.limit == 50
                        && query.before.is_none()
                        && query.text.trim() == "zone";
                    if valid {
                        counts.update(|c| c.0 += 1);
                        let _ = reply.send(Ok(search::Page {
                            conversation: direct.conversation.clone(),
                            hits: vec![Hit {
                                sender: direct.peer.clone(),
                                row: hit.clone(),
                            }],
                            next: None,
                        }));
                    } else {
                        counts.update(|c| c.3 += 1);
                        let _ = reply.send(Err("合成时间查询范围不符".into()));
                    }
                }
                Command::Chat(7, 4, Action::Files(query, reply)) => {
                    let valid = query.limit == 50
                        && query.before.is_none()
                        && query.text.is_empty()
                        && query
                            .conversation
                            .as_ref()
                            .is_none_or(|id| id == &direct.conversation);
                    if valid {
                        if query.conversation.is_some() {
                            counts.update(|c| c.1 += 1);
                        } else {
                            counts.update(|c| c.2 += 1);
                        }
                        let _ = reply.send(Ok(files::Page {
                            rows: vec![ConfirmedRow {
                                id: "synthetic-confirmed-time".into(),
                                transfer_id: "synthetic-time-transfer".into(),
                                conversation: direct.conversation.clone(),
                                peer: direct.peer.clone(),
                                name: "合成已确认时间.pdf".into(),
                                size: 4096,
                                sent: false,
                                at: instant,
                            }],
                            next: None,
                        }));
                    } else {
                        counts.update(|c| c.3 += 1);
                        let _ = reply.send(Err("合成文件时间查询范围不符".into()));
                    }
                }
                _ => counts.update(|c| c.3 += 1),
            }
        }
    });
    effect(move || {
        let (history, side, main, unexpected) = counts.get();
        eprintln!("local-time-fixture:queries:{history}:{side}:{main}:{unexpected}");
    });
    let page = signal(if std::env::args().any(|arg| arg == "--time-files") {
        Page::Files
    } else {
        Page::Messages
    });
    let main_commands = commands.clone();
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .flex_shrink_0()
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(
                    text(move || {
                        let (history, side, main, unexpected) = counts.get();
                        format!("合成时间查询:{history}:{side}:{main}:{unexpected}")
                    })
                    .text_size(px(12.)),
                ),
        )
        .child(when(
            move || page.get() == Page::Messages,
            move || {
                formal_panel_with_index(
                    state,
                    commands.clone(),
                    signal(false),
                    || true,
                    || true,
                    move |target| page.set(target),
                    || {},
                )
            },
        ))
        .child(when(
            move || page.get() == Page::Files,
            move || {
                file_screen::formal_panel_with_index(
                    state,
                    signal(false),
                    || true,
                    move |target| page.set(target),
                    |_| crate::collaboration_files::model::TransferState::Unknown,
                    main_commands.clone(),
                )
            },
        ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::{EngineConfig, Root};
    use std::{
        path::Path,
        time::{Duration, Instant},
    };

    // Use a distinct component constructor and an explicit parent path:
    // the #[component] macro's own lowercase constructor must not
    // shadow the actual isolated renderer and recursively mount itself.
    #[component]
    fn DeviceTimezoneHeadlessRoot() -> impl IntoElement {
        crate::apply_theme();
        super::fixture()
    }

    fn zone_change(root: &Path, stage: &str) -> Result<(), String> {
        std::fs::write(root.join(format!("ready-{stage}")), b"same mounted fixture")
            .map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(30);
        while !root.join(format!("changed-{stage}")).is_file() {
            if Instant::now() >= deadline {
                return Err(format!(
                    "isolated system timezone change was not witnessed: {stage}"
                ));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }

    // The dedicated CI job changes the disposable Linux runner's actual OS
    // timezone (no per-process TZ override), then restores it. Keep the same
    // presentation and synthetic actor alive through all changes, and assert
    // the actual rendered text and exact query counts, not a synthetic offset.
    #[test]
    #[ignore = "requires the isolated Linux system-timezone fixture driver"]
    fn live_mounted_time_labels_follow_device_timezone_without_new_reads() -> Result<(), String> {
        let root = std::env::var("JIJI_LIVE_TIMEZONE_FIXTURE").map_err(|e| e.to_string())?;
        let root = Path::new(&root);
        let mut app = nsh_testing::Headless::start(EngineConfig::new(Root::of::<
            DeviceTimezoneHeadlessRoot,
        >()))
        .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.wait_for("text:01:58")?;
        assert!(
            app.screen().count("text:01:58")? >= 2,
            "message and conversation list both display the real instant"
        );
        app.press("查找聊天记录")?;
        app.wait_for("text:输入关键词")?;
        app.type_text("text:输入关键词", "zone")?;
        app.wait_for("text:示例同事 · 01:58")?;
        app.wait_for("text:合成时间查询:1:0:0:0")?;
        zone_change(root, "shanghai")?;
        app.wait_for("text:示例同事 · 16:58")?;
        app.wait_for("text:16:58")?;
        assert!(!app.shows("text:示例同事 · 01:58"));
        app.wait_for("text:合成时间查询:1:0:0:0")?;
        app.press("关闭侧栏")?;
        assert!(app.screen().count("text:16:58")? >= 2);
        app.press("会话详情")?;
        app.press("会话文件")?;
        app.wait_for("text:确认时间 · 2026-12-31 16:58")?;
        app.wait_for("text:合成时间查询:1:1:0:0")?;
        zone_change(root, "phoenix")?;
        app.wait_for("text:确认时间 · 2026-12-31 01:58")?;
        assert!(!app.shows("text:确认时间 · 2026-12-31 16:58"));
        app.wait_for("text:合成时间查询:1:1:0:0")?;
        app.press("关闭侧栏")?;
        app.press("文件")?;
        app.wait_for("text:确认时间 · 2026-12-31 01:58")?;
        app.wait_for("text:合成时间查询:1:1:1:0")?;
        zone_change(root, "new-york")?;
        app.wait_for("text:确认时间 · 2026-12-31 03:58")?;
        assert!(!app.shows("text:确认时间 · 2026-12-31 01:58"));
        app.wait_for("text:合成时间查询:1:1:1:0")?;
        eprintln!(
            "local-time-fixture:live-change:phoenix-shanghai-phoenix-new-york:unchanged-instant:{INSTANT}:history1:side1:main1:unexpected0"
        );
        Ok(())
    }
}
