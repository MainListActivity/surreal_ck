//! Sample only; derives pane data from the accepted example message state.
use crate::{
    collaboration_message::model as message, collaboration_panels::model as pane, message_demo,
};

const JOBS: [&str; 9] = [
    "视觉设计师",
    "产品经理",
    "交互设计师",
    "设计负责人",
    "品牌设计师",
    "前端工程师",
    "用户研究员",
    "研发工程师",
    "运营经理",
];

fn member(person: message::Person) -> pane::Member {
    let job = person
        .id
        .strip_prefix("example-person-")
        .and_then(|index| index.parse::<usize>().ok())
        .and_then(|index| JOBS.get(index))
        .map(|job| (*job).to_owned());
    pane::Member { person, job }
}

fn from_selected(messages: &message::ScreenData, kind: Option<pane::PanelKind>) -> pane::PanelData {
    let selected = messages.selected();
    let snapshot = pane::Snapshot {
        phase: selected.map_or(message::ReadPhase::Unavailable, |c| c.thread_phase),
        has_snapshot: selected.is_some_and(|c| c.thread_phase == message::ReadPhase::Ready),
    };
    let members = selected
        .map(|c| c.members.iter().cloned().map(member).collect())
        .unwrap_or_default();
    let file_rows = selected
        .map(|c| {
            c.messages
                .iter()
                .filter_map(|m| {
                    m.attachment.as_ref().map(|a| pane::FileRow {
                        reference: pane::AttachmentRef {
                            message_id: m.id.clone(),
                            attachment_id: a.id.clone(),
                        },
                        name: a.name.clone(),
                        size_label: Some(a.size_label.clone()),
                        kind: a.kind,
                        can_open: a.can_open,
                        can_download: a.can_open,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let history_rows = selected
        .map(|c| {
            c.messages
                .iter()
                .map(|m| pane::HistoryRow {
                    message_id: m.id.clone(),
                    sender: m.sender.clone(),
                    time_label: m.time_label.clone(),
                    body: m.body.clone(),
                    file_name: m.attachment.as_ref().map(|a| a.name.clone()),
                    can_locate: true,
                })
                .collect()
        })
        .unwrap_or_default();
    pane::PanelData {
        scope: messages.scope.clone(),
        conversation_id: selected.map(|c| c.id.clone()).unwrap_or_default(),
        kind,
        details: snapshot,
        files: snapshot,
        history: snapshot,
        pinned: selected.and_then(|c| c.pinned),
        muted: selected.and_then(|c| c.muted),
        can_change_preferences: selected.is_some(),
        member_count: selected.and_then(|c| c.member_count),
        members,
        file_rows,
        history_rows,
        query: String::new(),
        notice: None,
    }
}

fn action(state: &pane::PanelData, action: pane::Intent) -> pane::ScopedIntent {
    pane::ScopedIntent {
        scope: state.scope.clone(),
        conversation_id: state.conversation_id.clone(),
        action,
    }
}

pub fn initial(scene: &str) -> (message::ScreenData, pane::PanelData) {
    let mut messages = message_demo::data(true);
    if scene == "empty-files" {
        let person = message::Person {
            id: "example-person-7".into(),
            name: "沈言".into(),
            picture: Some("person7".into()),
        };
        let id = "example-empty-direct".to_owned();
        messages.conversations.insert(
            2,
            message::Conversation {
                id: id.clone(),
                title: person.name.clone(),
                picture: person.picture.clone(),
                kind: message::ConversationKind::Direct,
                member_count: Some(2),
                members: vec![person, messages.account.clone()],
                summary: String::new(),
                time_label: String::new(),
                unread: Some(0),
                pinned: Some(false),
                muted: Some(false),
                announcement: None,
                messages: Vec::new(),
                thread_phase: message::ReadPhase::Ready,
                draft: String::new(),
                can_compose: true,
            },
        );
        messages.selected_id = Some(id);
    }
    let kind = match scene {
        "files" | "empty-files" => pane::PanelKind::Files,
        "history" | "search-empty" => pane::PanelKind::History,
        _ => pane::PanelKind::Details,
    };
    let mut panel = from_selected(&messages, Some(kind));
    // Apply actual local search intent to an actual message snapshot. The
    // screen's query contains the design's Chinese text; no fake result.
    let query = match scene {
        "history" => Some("新版"),
        "search-empty" => Some("不存在的示例历史"),
        _ => None,
    };
    if let Some(query) = query {
        let intent = action(&panel, pane::Intent::SearchHistory(query.into()));
        handle(&mut messages, &mut panel, intent);
    }
    (messages, panel)
}

fn current(messages: &message::ScreenData, panel: &pane::PanelData) -> bool {
    messages.scope.provenance == message::Provenance::Example
        && messages.scope == panel.scope
        && messages.selected_id.as_ref() == Some(&panel.conversation_id)
}

pub fn handle(
    messages: &mut message::ScreenData,
    panel: &mut pane::PanelData,
    intent: pane::ScopedIntent,
) {
    if !current(messages, panel) || !panel.valid_for(&intent.scope, &intent.conversation_id) {
        return;
    }
    match intent.action {
        pane::Intent::Close => {
            panel.kind = None;
            panel.query.clear();
            panel.notice = None;
        }
        pane::Intent::Open(kind) => {
            panel.kind = Some(kind);
            panel.query.clear();
            panel.notice = None;
        }
        pane::Intent::SetPinned(value) => {
            if panel.kind == Some(pane::PanelKind::Details)
                && panel.preferences_editable()
                && panel.pinned.is_some()
            {
                if let Some(c) = messages
                    .conversations
                    .iter_mut()
                    .find(|c| c.id == panel.conversation_id)
                {
                    c.pinned = Some(value);
                    panel.pinned = Some(value);
                    messages
                        .conversations
                        .sort_by_key(|c| !c.pinned.unwrap_or(false));
                }
            }
        }
        pane::Intent::SetMuted(value) => {
            if panel.kind == Some(pane::PanelKind::Details)
                && panel.preferences_editable()
                && panel.muted.is_some()
            {
                if let Some(c) = messages
                    .conversations
                    .iter_mut()
                    .find(|c| c.id == panel.conversation_id)
                {
                    c.muted = Some(value);
                    panel.muted = Some(value);
                }
            }
        }
        pane::Intent::OpenMember(id) => {
            if panel.details.phase == message::ReadPhase::Ready
                && panel.members.iter().any(|m| m.person.id == id)
            {
                panel.notice = Some("仅为示例 · 成员资料未连接真实服务。".into());
            }
        }
        pane::Intent::PreviewFile(id) => {
            if panel.kind == Some(pane::PanelKind::Files)
                && panel.files.phase == message::ReadPhase::Ready
                && panel
                    .file_rows
                    .iter()
                    .any(|f| f.reference == id && f.can_open)
            {
                panel.notice = Some("仅为示例 · 未读取任何真实文件。".into());
            }
        }
        pane::Intent::DownloadFile(id) => {
            if panel.kind == Some(pane::PanelKind::Files)
                && panel.files.phase == message::ReadPhase::Ready
                && panel
                    .file_rows
                    .iter()
                    .any(|f| f.reference == id && f.can_download)
            {
                panel.notice = Some("仅为示例 · 未下载或保存任何文件。".into());
            }
        }
        pane::Intent::SearchHistory(query) => {
            if panel.kind == Some(pane::PanelKind::History) {
                panel.query = query;
            }
        }
        pane::Intent::LocateMessage(id) => {
            if panel.kind == Some(pane::PanelKind::History)
                && panel.history.phase == message::ReadPhase::Ready
                && panel
                    .display_history()
                    .iter()
                    .any(|m| m.message_id == id && m.can_locate)
            {
                panel.kind = None;
                panel.notice = None;
                messages.notice = Some("已选择示例消息 · 未读取真实历史。".into());
            }
        }
        pane::Intent::ReadAgain(_kind) => panel.notice = Some("仅为示例 · 未发起真实读取。".into()),
        pane::Intent::DismissNotice => panel.notice = None,
    }
}

pub fn route_message(
    messages: &mut message::ScreenData,
    panel: &mut pane::PanelData,
    intent: message::ScopedIntent,
) {
    if messages.scope != intent.scope || messages.scope.provenance != message::Provenance::Example {
        return;
    }
    match intent.action {
        message::Intent::OpenTool(message::Tool::Details) => {
            let kind =
                (panel.kind != Some(pane::PanelKind::Details)).then_some(pane::PanelKind::Details);
            *panel = from_selected(messages, kind);
        }
        message::Intent::OpenTool(message::Tool::SearchHistory) => {
            let kind =
                (panel.kind != Some(pane::PanelKind::History)).then_some(pane::PanelKind::History);
            *panel = from_selected(messages, kind);
        }
        message::Intent::OpenConversation(_) | message::Intent::BackToList => {
            message_demo::handle(messages, intent);
            *panel = from_selected(messages, None);
        }
        _ => {
            message_demo::handle(messages, intent);
            let kind = panel.kind;
            let query = panel.query.clone();
            let notice = panel.notice.clone();
            *panel = from_selected(messages, kind);
            panel.query = query;
            panel.notice = notice;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actual_sample_transitions_and_scope_are_isolated() {
        let (mut messages, mut panel) = initial("details");
        assert_eq!(panel.member_count, Some(8));
        assert_eq!(panel.pinned, Some(true));
        assert_eq!(panel.muted, Some(false));
        let intent = action(&panel, pane::Intent::SetMuted(true));
        handle(&mut messages, &mut panel, intent);
        assert_eq!(messages.selected().unwrap().muted, Some(true));
        assert_eq!(panel.muted, Some(true));
        assert_eq!(panel.pinned, Some(true));
        let intent = action(&panel, pane::Intent::SetPinned(false));
        handle(&mut messages, &mut panel, intent);
        assert_eq!(messages.selected().unwrap().pinned, Some(false));
        assert_eq!(panel.pinned, Some(false));
        let before = (messages.clone(), panel.clone());
        let mut wrong = action(&panel, pane::Intent::SetMuted(false));
        wrong.scope.generation += 1;
        handle(&mut messages, &mut panel, wrong);
        assert_eq!((messages.clone(), panel.clone()), before);
        let mut wrong = action(&panel, pane::Intent::SetMuted(false));
        wrong.conversation_id = "example-other-conversation".into();
        handle(&mut messages, &mut panel, wrong);
        assert_eq!((messages, panel), before);
    }

    #[test]
    fn empty_files_and_empty_history_are_actual_snapshot_results() {
        let (messages, panel) = initial("empty-files");
        assert!(messages.selected().unwrap().messages.is_empty());
        assert_eq!(panel.files.phase, message::ReadPhase::Ready);
        assert!(panel.display_files().is_empty());
        let (mut messages, mut panel) = initial("history");
        let results = panel.display_history();
        assert_eq!(results.len(), 1);
        assert!(results[0].body.contains("新版"));
        let intent = action(
            &panel,
            pane::Intent::SearchHistory("不存在的示例历史".into()),
        );
        handle(&mut messages, &mut panel, intent);
        assert_eq!(panel.history.phase, message::ReadPhase::Ready);
        assert!(panel.display_history().is_empty());
        panel.files.phase = message::ReadPhase::Failed;
        panel.files.has_snapshot = false;
        panel.kind = Some(pane::PanelKind::Files);
        assert!(panel.display_files().is_empty());
        assert_eq!(panel.snapshot().status_text(), Some("读取失败，请重试。"));
    }

    #[test]
    fn file_controls_never_claim_real_action() {
        let (mut messages, mut panel) = initial("files");
        let rows = panel.display_files();
        assert_eq!(rows.len(), 2);
        let intent = action(
            &panel,
            pane::Intent::DownloadFile(rows[0].reference.clone()),
        );
        handle(&mut messages, &mut panel, intent);
        assert!(panel.notice.as_ref().unwrap().contains("未下载或保存"));
        let intent = action(&panel, pane::Intent::PreviewFile(rows[1].reference.clone()));
        handle(&mut messages, &mut panel, intent);
        assert!(
            panel
                .notice
                .as_ref()
                .unwrap()
                .contains("未读取任何真实文件")
        );
    }
}
