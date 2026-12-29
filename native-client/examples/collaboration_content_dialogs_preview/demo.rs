//! Example-only intent router; opens no service, file, device or network.
use crate::{
    collaboration_content_dialogs::model as dialog, collaboration_message::model as message,
    message_demo,
};

fn selected_ready(data: &message::ScreenData) -> Option<&message::Conversation> {
    data.selected()
        .filter(|entry| entry.thread_phase == message::ReadPhase::Ready)
}

fn open(data: &message::ScreenData, body: dialog::Body) -> Option<dialog::DialogData> {
    let selected = selected_ready(data)?;
    Some(dialog::DialogData {
        scope: data.scope.clone(),
        conversation_id: selected.id.clone(),
        phase: message::ReadPhase::Ready,
        body: Some(body),
        notice: None,
    })
}

pub fn route(
    messages: &mut message::ScreenData,
    current: &mut Option<dialog::DialogData>,
    intent: message::ScopedIntent,
) {
    if messages.scope != intent.scope || messages.scope.provenance != message::Provenance::Example {
        return;
    }
    match intent.action {
        message::Intent::OpenTool(message::Tool::Announcement) => {
            if let Some(text) =
                selected_ready(messages).and_then(|entry| entry.announcement.clone())
            {
                *current = open(
                    messages,
                    dialog::Body::Announcement {
                        text,
                        can_start_review: true,
                    },
                );
            }
        }
        message::Intent::OpenAttachment { conversation, id } => {
            if let Some(entry) = selected_ready(messages).filter(|entry| entry.id == conversation)
                && let Some((item, file)) = entry.messages.iter().find_map(|item| {
                    item.attachment
                        .as_ref()
                        .filter(|file| file.id == id && file.can_open)
                        .map(|file| (item, file))
                })
            {
                *current = open(
                    messages,
                    dialog::Body::Attachment {
                        reference: dialog::FileRef {
                            message_id: item.id.clone(),
                            attachment_id: file.id.clone(),
                        },
                        name: file.name.clone(),
                        kind: file.kind,
                        picture: file.picture.clone(),
                        can_download: true,
                    },
                );
            }
        }
        _ => {
            if current.is_none() {
                message_demo::handle(messages, intent);
            }
        }
    }
}

pub fn handle(
    messages: &message::ScreenData,
    current: &mut Option<dialog::DialogData>,
    intent: dialog::ScopedIntent,
) {
    if messages.scope.provenance != message::Provenance::Example
        || messages.scope != intent.scope
        || messages.selected_id.as_ref() != Some(&intent.conversation_id)
        || !current
            .as_ref()
            .is_some_and(|entry| entry.valid_for(&intent.scope, &intent.conversation_id))
    {
        return;
    }

    if intent.action == dialog::Intent::Close {
        *current = None;
        return;
    }
    let Some(entry) = current.as_mut() else {
        return;
    };
    match intent.action {
        dialog::Intent::StartReview
            if entry.phase == message::ReadPhase::Ready
                && matches!(
                    entry.body,
                    Some(dialog::Body::Announcement {
                        can_start_review: true,
                        ..
                    })
                ) =>
        {
            entry.notice = Some("仅为示例 · 未创建会议或启用音视频。".into());
        }
        dialog::Intent::Download(ref target)
            if entry.phase == message::ReadPhase::Ready
                && matches!(&entry.body, Some(dialog::Body::Attachment { reference, can_download: true, .. }) if reference == target) =>
        {
            entry.notice = Some("仅为示例 · 未下载、读取或保存任何文件。".into());
        }
        dialog::Intent::ReadAgain => entry.notice = Some("仅为示例 · 未发起真实读取。".into()),
        dialog::Intent::DismissNotice => entry.notice = None,
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg_intent(data: &message::ScreenData, action: message::Intent) -> message::ScopedIntent {
        message::ScopedIntent {
            scope: data.scope.clone(),
            action,
        }
    }
    fn dialog_intent(data: &dialog::DialogData, action: dialog::Intent) -> dialog::ScopedIntent {
        dialog::ScopedIntent {
            scope: data.scope.clone(),
            conversation_id: data.conversation_id.clone(),
            action,
        }
    }

    #[test]
    fn announcement_only_shows_example_and_closes_without_writes() {
        let mut messages = message_demo::data(true);
        let before = messages.clone();
        let mut current = None;
        let action = msg_intent(
            &messages,
            message::Intent::OpenTool(message::Tool::Announcement),
        );
        route(&mut messages, &mut current, action);
        assert!(matches!(
            current.as_ref().and_then(|entry| entry.body.as_ref()),
            Some(dialog::Body::Announcement { .. })
        ));
        let action = dialog_intent(current.as_ref().unwrap(), dialog::Intent::StartReview);
        handle(&messages, &mut current, action);
        assert!(
            current
                .as_ref()
                .unwrap()
                .notice
                .as_deref()
                .unwrap()
                .contains("未创建会议")
        );
        let action = dialog_intent(current.as_ref().unwrap(), dialog::Intent::Close);
        handle(&messages, &mut current, action);
        assert_eq!(current, None);
        assert_eq!(messages, before);
    }

    #[test]
    fn both_attachments_are_selected_by_typed_id_and_cannot_download() {
        let mut messages = message_demo::data(true);
        let before = messages.clone();
        let mut current = None;
        for (id, kind) in [
            ("example-cover", message::AttachmentKind::Image),
            ("example-pdf", message::AttachmentKind::Pdf),
        ] {
            let action = msg_intent(
                &messages,
                message::Intent::OpenAttachment {
                    conversation: messages.selected_id.clone().unwrap(),
                    id: id.into(),
                },
            );
            route(&mut messages, &mut current, action);
            let Some(dialog::Body::Attachment {
                reference,
                kind: actual,
                ..
            }) = current.as_ref().unwrap().body.as_ref()
            else {
                panic!("missing example attachment")
            };
            assert_eq!(*actual, kind);
            assert_eq!(reference.attachment_id, id);
            assert!(matches!(
                &reference.message_id,
                message::MessageId::Example(_)
            ));
            let mut wrong = reference.clone();
            wrong.attachment_id = "example-other".into();
            let action = dialog_intent(current.as_ref().unwrap(), dialog::Intent::Download(wrong));
            handle(&messages, &mut current, action);
            assert!(current.as_ref().unwrap().notice.is_none());
            let reference = match current.as_ref().unwrap().body.as_ref().unwrap() {
                dialog::Body::Attachment { reference, .. } => reference.clone(),
                _ => unreachable!(),
            };
            let action = dialog_intent(
                current.as_ref().unwrap(),
                dialog::Intent::Download(reference),
            );
            handle(&messages, &mut current, action);
            assert!(
                current
                    .as_ref()
                    .unwrap()
                    .notice
                    .as_deref()
                    .unwrap()
                    .contains("未下载")
            );
            let action = dialog_intent(current.as_ref().unwrap(), dialog::Intent::Close);
            handle(&messages, &mut current, action);
            assert_eq!(current, None);
        }
        assert_eq!(messages, before);
    }

    #[test]
    fn stale_and_live_scope_and_failed_read_do_not_open_or_act() {
        let mut messages = message_demo::data(true);
        let mut current = None;
        let mut stale = msg_intent(
            &messages,
            message::Intent::OpenTool(message::Tool::Announcement),
        );
        stale.scope.generation += 1;
        route(&mut messages, &mut current, stale);
        assert!(current.is_none());
        let invalid = msg_intent(
            &messages,
            message::Intent::OpenAttachment {
                conversation: "example-other-conversation".into(),
                id: "example-cover".into(),
            },
        );
        route(&mut messages, &mut current, invalid);
        assert!(current.is_none());
        let action = msg_intent(
            &messages,
            message::Intent::OpenTool(message::Tool::Announcement),
        );
        route(&mut messages, &mut current, action);
        let mut stale = dialog_intent(current.as_ref().unwrap(), dialog::Intent::Close);
        stale.scope.generation += 1;
        let before = current.clone();
        handle(&messages, &mut current, stale);
        assert_eq!(current, before);
        current.as_mut().unwrap().phase = message::ReadPhase::Failed;
        let action = dialog_intent(current.as_ref().unwrap(), dialog::Intent::StartReview);
        handle(&messages, &mut current, action);
        assert!(current.as_ref().unwrap().notice.is_none());
        assert_eq!(
            current.as_ref().unwrap().status_text(),
            Some("读取失败，请重试。")
        );
        messages.scope.provenance = message::Provenance::Live;
        let before = current.clone();
        let action = msg_intent(
            &messages,
            message::Intent::OpenTool(message::Tool::Announcement),
        );
        route(&mut messages, &mut current, action);
        assert_eq!(current, before);
    }
}
