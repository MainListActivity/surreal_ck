//! Synthetic-only controller. No real send, file, notifications or remote service.
use crate::{
    collaboration_input_menus::model as menu, collaboration_message::model as message, message_demo,
};

fn valid(data: &message::ScreenData, scope: &message::ScreenScope, id: &str) -> bool {
    data.scope == *scope
        && data.scope.provenance == message::Provenance::Example
        && data.account.id == scope.account_id
        && data
            .selected()
            .is_some_and(|t| t.id == id && t.thread_phase == message::ReadPhase::Ready)
}

pub fn route(
    data: &mut message::ScreenData,
    current: &mut Option<menu::MenuData>,
    intent: message::ScopedIntent,
) {
    if data.scope != intent.scope || data.scope.provenance != message::Provenance::Example {
        return;
    }
    let selected = match &intent.action {
        message::Intent::OpenTool(message::Tool::Emoji) => Some(menu::Menu::Faces),
        message::Intent::OpenTool(message::Tool::Mention) => Some(menu::Menu::Mention),
        message::Intent::OpenTool(message::Tool::SendMode) => Some(menu::Menu::SendMode),
        _ => None,
    };
    if let Some(menu) = selected {
        let Some(thread) = data.selected() else {
            return;
        };
        if !valid(data, &intent.scope, &thread.id) {
            return;
        }
        if current
            .as_ref()
            .is_some_and(|d| d.valid_for(&intent.scope, &thread.id) && d.menu == menu)
        {
            *current = None;
            return;
        }
        *current = Some(menu::MenuData {
            scope: data.scope.clone(),
            conversation_id: thread.id.clone(),
            menu,
            members: thread
                .members
                .iter()
                .filter(|p| p.id != data.account.id)
                .cloned()
                .collect(),
            can_insert: thread.can_compose,
            send_on_enter: data.send_on_enter,
        });
        return;
    }
    if current.is_some() {
        return;
    }
    message_demo::handle(data, intent);
}

pub fn handle(
    data: &mut message::ScreenData,
    current: &mut Option<menu::MenuData>,
    intent: menu::ScopedIntent,
) {
    if !valid(data, &intent.scope, &intent.conversation_id)
        || !current
            .as_ref()
            .is_some_and(|d| d.valid_for(&intent.scope, &intent.conversation_id))
    {
        return;
    }
    if intent.action == menu::Intent::Close {
        *current = None;
        return;
    }
    let Some(d) = current.as_ref() else { return };
    match intent.action {
        menu::Intent::ChooseSendMode(enter)
            if d.menu == menu::Menu::SendMode
                && d.send_on_enter.is_some()
                && data.send_on_enter.is_some() =>
        {
            data.send_on_enter = Some(enter);
            *current = None;
        }
        menu::Intent::InsertFace(index) if d.menu == menu::Menu::Faces && d.can_insert => {
            let Some(face) = menu::FACES.get(index) else {
                return;
            };
            if let Some(t) = data
                .conversations
                .iter_mut()
                .find(|t| t.id == intent.conversation_id && t.can_compose)
            {
                t.draft.push_str(face);
                *current = None;
            }
        }
        menu::Intent::InsertMention(id) if d.menu == menu::Menu::Mention && d.can_insert => {
            if id == data.account.id || !d.members.iter().any(|p| p.id == id) {
                return;
            }
            if let Some(t) = data
                .conversations
                .iter_mut()
                .find(|t| t.id == intent.conversation_id && t.can_compose)
            {
                if let Some(p) = t.members.iter().find(|p| p.id == id) {
                    t.draft.push_str(&format!("@{} ", p.name));
                    *current = None;
                }
            }
        }
        _ => {}
    }
}

/// Counts/flags only from the isolated example. The X11 test can confirm
/// actual key and click effects without guessing from a changed image.
pub fn trace(data: &message::ScreenData, current: &Option<menu::MenuData>) {
    if data.scope.provenance != message::Provenance::Example {
        return;
    }
    if let Some(t) = data.selected() {
        let mode = match data.send_on_enter {
            Some(true) => "enter",
            Some(false) => "chord",
            None => "unknown",
        };
        let kind = match current.as_ref().map(|d| d.menu) {
            Some(menu::Menu::Faces) => "faces",
            Some(menu::Menu::Mention) => "mention",
            Some(menu::Menu::SendMode) => "mode",
            None => "closed",
        };
        println!(
            "SYNTHETIC_MENU_OBSERVATION state={} mode={} history={} draft_bytes={} newlines={} example_only={}",
            kind,
            mode,
            t.messages.len(),
            t.draft.len(),
            t.draft.bytes().filter(|b| *b == b'\n').count(),
            t.messages
                .iter()
                .filter(|m| m.delivery == message::Delivery::ExampleOnly)
                .count()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open(data: &mut message::ScreenData, tool: message::Tool) -> Option<menu::MenuData> {
        let mut state = None;
        let event = message::ScopedIntent {
            scope: data.scope.clone(),
            action: message::Intent::OpenTool(tool),
        };
        route(data, &mut state, event);
        state
    }
    fn event(state: &Option<menu::MenuData>, action: menu::Intent) -> menu::ScopedIntent {
        let d = state.as_ref().unwrap();
        menu::ScopedIntent {
            scope: d.scope.clone(),
            conversation_id: d.conversation_id.clone(),
            action,
        }
    }
    #[test]
    fn inserts_faces_and_mentions_only_in_current_example_draft() {
        let mut data = message_demo::data(true);
        let mut expected = data.clone();
        let mut state = open(&mut data, message::Tool::Emoji);
        let e = event(&state, menu::Intent::InsertFace(0));
        handle(&mut data, &mut state, e);
        expected.conversations[0].draft.push_str(menu::FACES[0]);
        assert_eq!(data, expected);
        assert!(state.is_none());
        let mut state = open(&mut data, message::Tool::Mention);
        assert_eq!(state.as_ref().unwrap().members.len(), 7);
        let id = state.as_ref().unwrap().members[0].id.clone();
        let e = event(&state, menu::Intent::InsertMention(id));
        handle(&mut data, &mut state, e);
        expected.conversations[0].draft.push_str("@林小满 ");
        assert_eq!(data, expected);
        assert!(state.is_none());
    }
    #[test]
    fn choosing_mode_is_not_a_send_and_unknown_does_not_become_known() {
        let mut data = message_demo::data(true);
        let mut expected = data.clone();
        data.conversations[0].draft = "示例未发送".into();
        expected.conversations[0].draft = data.conversations[0].draft.clone();
        let mut state = open(&mut data, message::Tool::SendMode);
        let e = event(&state, menu::Intent::ChooseSendMode(false));
        handle(&mut data, &mut state, e);
        expected.send_on_enter = Some(false);
        assert_eq!(data, expected);
        assert!(state.is_none());
        data.send_on_enter = None;
        let before = data.clone();
        let mut state = open(&mut data, message::Tool::SendMode);
        let e = event(&state, menu::Intent::ChooseSendMode(true));
        handle(&mut data, &mut state, e);
        assert_eq!(data, before);
    }
    #[test]
    fn rejects_self_unknown_stale_or_other_thread_and_live() {
        let mut data = message_demo::data(true);
        let mut state = open(&mut data, message::Tool::Mention);
        let before = data.clone();
        let e = event(&state, menu::Intent::InsertMention(data.account.id.clone()));
        handle(&mut data, &mut state, e);
        assert_eq!(data, before);
        assert!(state.is_some());
        let mut e = event(
            &state,
            menu::Intent::InsertMention("example-person-0".into()),
        );
        e.scope.generation += 1;
        handle(&mut data, &mut state, e);
        assert_eq!(data, before);
        let e = event(
            &state,
            menu::Intent::InsertMention("example-person-0".into()),
        );
        data.selected_id = Some(data.conversations[1].id.clone());
        let before = data.clone();
        handle(&mut data, &mut state, e);
        assert_eq!(data, before);
        data.scope.provenance = message::Provenance::Live;
        assert!(open(&mut data, message::Tool::Mention).is_none());
    }
}
