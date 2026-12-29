//! Example only. Known synthetic messages are never sent to any service.
use crate::{
    collaboration_assistant_dialog::model as dialog, collaboration_message::model as message,
    message_demo,
};

fn valid(data: &message::ScreenData, scope: &message::ScreenScope, conversation: &str) -> bool {
    data.scope == *scope
        && data.scope.provenance == message::Provenance::Example
        && data.account.id == scope.account_id
        && data.selected().is_some_and(|thread| {
            thread.id == conversation
                && thread.thread_phase == message::ReadPhase::Ready
                && thread
                    .messages
                    .iter()
                    .all(|m| matches!(&m.id, message::MessageId::Example(_)))
        })
}

pub fn route(
    data: &mut message::ScreenData,
    state: &mut Option<dialog::DialogData>,
    intent: message::ScopedIntent,
) {
    if data.scope != intent.scope
        || data.scope.provenance != message::Provenance::Example
        || state.is_some()
    {
        return;
    }
    if intent.action == message::Intent::OpenTool(message::Tool::Ask) {
        let Some(thread) = data.selected() else {
            return;
        };
        if valid(data, &intent.scope, &thread.id) {
            *state = Some(dialog::DialogData {
                scope: data.scope.clone(),
                conversation_id: thread.id.clone(),
                can_request: true,
                can_insert: thread.can_compose,
                answer: None,
            });
        }
        return;
    }
    message_demo::handle(data, intent);
}

fn answer(thread: &message::Conversation, account_id: &str, prompt: dialog::Prompt) -> String {
    match prompt {
        dialog::Prompt::Recap => {
            let mut lines = thread
                .messages
                .iter()
                .rev()
                .take(4)
                .map(|m| {
                    let body = if m.body.is_empty() {
                        m.attachment.as_ref().map_or("", |a| a.name.as_str())
                    } else {
                        m.body.as_str()
                    };
                    format!("{}：{}", m.sender.name, body)
                })
                .collect::<Vec<_>>();
            lines.reverse();
            if lines.is_empty() {
                "还没有可整理的消息。".into()
            } else {
                lines.join("\n")
            }
        }
        dialog::Prompt::Tasks => thread
            .announcement
            .clone()
            .unwrap_or_else(|| "当前会话没有标记待办。".into()),
        dialog::Prompt::Reply => {
            if thread
                .messages
                .iter()
                .rev()
                .find(|m| m.sender.id != account_id)
                .is_some_and(|m| m.attachment.is_some())
            {
                "收到，我先看看文件，稍后把反馈整理给你。".into()
            } else {
                "好的，收到，谢谢！".into()
            }
        }
    }
}

pub fn handle(
    data: &mut message::ScreenData,
    state: &mut Option<dialog::DialogData>,
    intent: dialog::ScopedIntent,
) {
    if !valid(data, &intent.scope, &intent.conversation_id)
        || !state
            .as_ref()
            .is_some_and(|d| d.valid_for(&intent.scope, &intent.conversation_id))
    {
        return;
    }
    if intent.action == dialog::Intent::Close {
        *state = None;
        return;
    }
    match intent.action {
        dialog::Intent::Choose(prompt) => {
            if let (Some(d), Some(thread)) = (state.as_mut(), data.selected()) {
                if d.can_request {
                    d.answer = Some(dialog::Answer::Example(answer(
                        thread,
                        &data.account.id,
                        prompt,
                    )));
                }
            }
        }
        dialog::Intent::InsertIntoDraft => {
            let Some(d) = state.as_ref() else { return };
            if !d.can_insert {
                return;
            }
            let Some(body) = d.current_answer().map(str::to_owned) else {
                return;
            };
            if let Some(thread) = data
                .conversations
                .iter_mut()
                .find(|t| t.id == intent.conversation_id && t.can_compose)
            {
                thread.draft.push_str(&body);
                *state = None;
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open(data: &mut message::ScreenData) -> Option<dialog::DialogData> {
        let mut s = None;
        let event = message::ScopedIntent {
            scope: data.scope.clone(),
            action: message::Intent::OpenTool(message::Tool::Ask),
        };
        route(data, &mut s, event);
        s
    }
    fn intent(state: &Option<dialog::DialogData>, action: dialog::Intent) -> dialog::ScopedIntent {
        let d = state.as_ref().unwrap();
        dialog::ScopedIntent {
            scope: d.scope.clone(),
            conversation_id: d.conversation_id.clone(),
            action,
        }
    }
    #[test]
    fn example_three_responses_from_current_thread_and_no_history_changes() {
        let mut data = message_demo::data(true);
        let before = data.clone();
        let mut state = open(&mut data);
        for (p, needle) in [
            (dialog::Prompt::Recap, "新版的品牌主视觉"),
            (dialog::Prompt::Tasks, "本周五 15:00"),
            (dialog::Prompt::Reply, "收到，我先看看文件"),
        ] {
            let event = intent(&state, dialog::Intent::Choose(p));
            handle(&mut data, &mut state, event);
            assert!(
                state
                    .as_ref()
                    .unwrap()
                    .current_answer()
                    .unwrap()
                    .contains(needle)
            );
        }
        assert_eq!(data, before);
    }
    #[test]
    fn inserts_only_with_current_scope_appending_to_existing_example_draft() {
        let mut data = message_demo::data(true);
        data.conversations[0].draft = "已有示例草稿\n".into();
        let mut expected = data.clone();
        let mut state = open(&mut data);
        let event = intent(&state, dialog::Intent::Choose(dialog::Prompt::Reply));
        handle(&mut data, &mut state, event);
        let response = state.as_ref().unwrap().current_answer().unwrap().to_owned();
        let event = intent(&state, dialog::Intent::InsertIntoDraft);
        handle(&mut data, &mut state, event.clone());
        assert!(state.is_none());
        expected.conversations[0].draft.push_str(&response);
        assert_eq!(data, expected);
        handle(&mut data, &mut state, event);
        assert_eq!(data, expected);
    }
    #[test]
    fn rejects_live_stale_thread_scope_unknown_and_mismatched_provenance() {
        let mut data = message_demo::data(true);
        let mut state = open(&mut data);
        let mut event = intent(&state, dialog::Intent::Choose(dialog::Prompt::Recap));
        event.scope.generation += 1;
        handle(&mut data, &mut state, event);
        assert!(state.as_ref().unwrap().answer.is_none());
        let event = intent(&state, dialog::Intent::Choose(dialog::Prompt::Recap));
        data.selected_id = Some(data.conversations[1].id.clone());
        handle(&mut data, &mut state, event);
        assert!(state.as_ref().unwrap().answer.is_none());
        data.scope.provenance = message::Provenance::Live;
        assert!(open(&mut data).is_none());
        assert_eq!(
            dialog::Answer::Example("示例".into()).text_for(message::Provenance::Live),
            None
        );
        assert_eq!(
            dialog::Answer::Provided("正式".into()).text_for(message::Provenance::Example),
            None
        );
        data.scope.provenance = message::Provenance::Example;
        data.conversations[1].thread_phase = message::ReadPhase::Failed;
        assert!(open(&mut data).is_none());
    }
}
