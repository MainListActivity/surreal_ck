//! Separate, memory-only example adapter, joining sample scopes explicitly.
use crate::{
    collaboration_contacts::model as directory, collaboration_member_dialogs::model as dialog,
    collaboration_message::model as message, contacts_demo, message_demo,
};

pub fn initial(mobile_thread: bool) -> (message::ScreenData, directory::ScreenData) {
    let messages = message_demo::data(mobile_thread);
    let mut people = contacts_demo::data();
    // Both inputs are under a single explicitly synthetic workspace.
    people.scope.workspace_id = messages.scope.workspace_id.clone();
    people.scope.generation = messages.scope.generation;
    (messages, people)
}

fn same_sample(messages: &message::ScreenData, people: &directory::ScreenData) -> bool {
    if messages.scope.provenance != message::Provenance::Example
        || people.scope.provenance != directory::Provenance::Example
        || messages.scope.workspace_id != people.scope.workspace_id
        || messages.scope.generation != people.scope.generation
        || !people.valid_for(&people.scope)
        || messages.scope.account_id != messages.account.id
    {
        return false;
    }
    // Known fixture indices only; do not derive actual account IDs from names.
    match people.scope.account_id {
        directory::MemberId::Example(index) => {
            messages.account.id == format!("example-person-{index}")
        }
        directory::MemberId::Live(_) => false,
    }
}

fn open(
    messages: &message::ScreenData,
    people: &directory::ScreenData,
    page: dialog::Page,
) -> Option<dialog::DialogData> {
    if !same_sample(messages, people) {
        return None;
    }
    Some(dialog::DialogData {
        scope: messages.scope.clone(),
        directory_scope: people.scope.clone(),
        phase: people.phase,
        contacts: people.contacts.clone(),
        team_name: Some("吉吉团队".into()),
        page,
        query: String::new(),
        notice: None,
    })
}

pub fn route_contact(
    messages: &message::ScreenData,
    people: &mut directory::ScreenData,
    current: &mut Option<dialog::DialogData>,
    intent: directory::ScopedIntent,
) {
    if !same_sample(messages, people) || people.scope != intent.scope || current.is_some() {
        return;
    }
    match intent.action {
        directory::Intent::OpenProfile(id)
            if people.phase == directory::ReadPhase::Ready
                && people.contacts.iter().any(|person| person.id == id) =>
        {
            *current = open(messages, people, dialog::Page::Profile(id));
        }
        _ => contacts_demo::handle(people, intent),
    }
}

pub fn route_message(
    messages: &mut message::ScreenData,
    people: &directory::ScreenData,
    current: &mut Option<dialog::DialogData>,
    intent: message::ScopedIntent,
    initial_search: Option<&str>,
) {
    if !same_sample(messages, people) || messages.scope != intent.scope || current.is_some() {
        return;
    }
    match intent.action {
        message::Intent::OpenTool(message::Tool::NewConversation) => {
            *current = open(messages, people, dialog::Page::NewConversation);
            // The Chinese zero-result fixture uses the same scoped Search
            // intent and the same filtering as actual typing, not a fake row.
            if let Some(query) = initial_search {
                let search = dialog::ScopedIntent {
                    scope: messages.scope.clone(),
                    directory_scope: people.scope.clone(),
                    action: dialog::Intent::Search(query.into()),
                };
                handle(messages, people, current, search);
            }
        }
        _ => message_demo::handle(messages, intent),
    }
}

pub fn handle(
    messages: &message::ScreenData,
    people: &directory::ScreenData,
    current: &mut Option<dialog::DialogData>,
    intent: dialog::ScopedIntent,
) {
    if !same_sample(messages, people)
        || messages.scope != intent.scope
        || people.scope != intent.directory_scope
        || !current
            .as_ref()
            .is_some_and(|d| d.valid_for(&intent.scope, &intent.directory_scope))
    {
        return;
    }
    if intent.action == dialog::Intent::Close {
        *current = None;
        return;
    }
    let Some(data) = current.as_mut() else { return };
    match intent.action {
        dialog::Intent::Search(query)
            if data.page == dialog::Page::NewConversation
                && data.phase == directory::ReadPhase::Ready =>
        {
            data.query = query
        }
        dialog::Intent::OpenDirect(ref member)
            if data.phase == directory::ReadPhase::Ready
                && !data.is_self(member)
                && (data.profile().is_some_and(|person| &person.id == member)
                    || data.matches().iter().any(|person| &person.id == member)) =>
        {
            data.notice = Some("仅为示例 · 已选择成员，未新建或发送真实会话。".into());
        }
        dialog::Intent::PreviewCall(ref member)
            if data.phase == directory::ReadPhase::Ready
                && !data.is_self(member)
                && data.profile().is_some_and(|person| &person.id == member) =>
        {
            data.notice = Some("仅为示例 · 未发起会议、邀请或启用设备。".into());
        }
        dialog::Intent::PersonalSettings
            if data
                .profile()
                .is_some_and(|person| data.is_self(&person.id)) =>
        {
            data.notice = Some("仅为示例 · 未修改真实账户设置。".into());
        }
        dialog::Intent::ReadAgain => data.notice = Some("仅为示例 · 未发起真实读取。".into()),
        dialog::Intent::DismissNotice => data.notice = None,
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member_action(
        people: &directory::ScreenData,
        id: directory::MemberId,
    ) -> directory::ScopedIntent {
        directory::ScopedIntent {
            scope: people.scope.clone(),
            action: directory::Intent::OpenProfile(id),
        }
    }

    fn action(data: &dialog::DialogData, action: dialog::Intent) -> dialog::ScopedIntent {
        dialog::ScopedIntent {
            scope: data.scope.clone(),
            directory_scope: data.directory_scope.clone(),
            action,
        }
    }

    #[test]
    fn profile_selection_self_and_other_are_id_based_without_writes() {
        let (messages, mut people) = initial(false);
        let before = (messages.clone(), people.clone());
        let mut current = None;
        let intent = member_action(&people, directory::MemberId::Example(0));
        route_contact(&messages, &mut people, &mut current, intent);
        let view = current.as_ref().unwrap();
        assert_eq!(view.profile().unwrap().id, directory::MemberId::Example(0));
        assert!(!view.is_self(&view.profile().unwrap().id));
        let intent = action(
            view,
            dialog::Intent::OpenDirect(directory::MemberId::Example(1)),
        );
        handle(&messages, &people, &mut current, intent);
        assert!(current.as_ref().unwrap().notice.is_none());
        let intent = action(
            current.as_ref().unwrap(),
            dialog::Intent::PreviewCall(directory::MemberId::Example(0)),
        );
        handle(&messages, &people, &mut current, intent);
        assert!(
            current
                .as_ref()
                .unwrap()
                .notice
                .as_deref()
                .unwrap()
                .contains("未发起")
        );
        let intent = action(current.as_ref().unwrap(), dialog::Intent::Close);
        handle(&messages, &people, &mut current, intent);
        let intent = member_action(&people, directory::MemberId::Example(3));
        route_contact(&messages, &mut people, &mut current, intent);
        let view = current.as_ref().unwrap();
        assert!(view.is_self(&view.profile().unwrap().id));
        let intent = action(view, dialog::Intent::PersonalSettings);
        handle(&messages, &people, &mut current, intent);
        assert!(
            current
                .as_ref()
                .unwrap()
                .notice
                .as_deref()
                .unwrap()
                .contains("未修改")
        );
        assert_eq!((messages, people), before);
    }

    #[test]
    fn new_conversation_filters_actual_directory_and_never_includes_self() {
        let (mut messages, people) = initial(false);
        let before = messages.clone();
        let mut current = None;
        let intent = message::ScopedIntent {
            scope: messages.scope.clone(),
            action: message::Intent::OpenTool(message::Tool::NewConversation),
        };
        route_message(&mut messages, &people, &mut current, intent, None);
        let data = current.as_ref().unwrap();
        assert_eq!(data.matches().len(), 8);
        assert!(
            data.matches()
                .iter()
                .all(|person| !data.is_self(&person.id))
        );
        let intent = action(data, dialog::Intent::Search("不存在的示例成员".into()));
        handle(&messages, &people, &mut current, intent);
        assert!(current.as_ref().unwrap().matches().is_empty());
        assert_eq!(current.as_ref().unwrap().status_text(), None);
        let intent = action(
            current.as_ref().unwrap(),
            dialog::Intent::OpenDirect(directory::MemberId::Example(0)),
        );
        handle(&messages, &people, &mut current, intent);
        assert!(current.as_ref().unwrap().notice.is_none());
        let intent = action(
            current.as_ref().unwrap(),
            dialog::Intent::Search("林小满".into()),
        );
        handle(&messages, &people, &mut current, intent);
        assert_eq!(current.as_ref().unwrap().matches().len(), 1);
        let intent = action(
            current.as_ref().unwrap(),
            dialog::Intent::OpenDirect(directory::MemberId::Example(0)),
        );
        handle(&messages, &people, &mut current, intent);
        assert!(
            current
                .as_ref()
                .unwrap()
                .notice
                .as_deref()
                .unwrap()
                .contains("未新建")
        );
        assert_eq!(messages, before);
    }

    #[test]
    fn mismatched_scope_and_failed_directory_are_not_current_data() {
        let (mut messages, mut people) = initial(false);
        let mut current = None;
        let mut intent = member_action(&people, directory::MemberId::Example(0));
        intent.scope.generation += 1;
        route_contact(&messages, &mut people, &mut current, intent);
        assert!(current.is_none());
        people.phase = directory::ReadPhase::Failed;
        let intent = message::ScopedIntent {
            scope: messages.scope.clone(),
            action: message::Intent::OpenTool(message::Tool::NewConversation),
        };
        route_message(&mut messages, &people, &mut current, intent, None);
        assert!(current.as_ref().unwrap().matches().is_empty());
        assert_eq!(
            current.as_ref().unwrap().status_text(),
            Some("读取成员失败，请重试。")
        );
        let mut stale = action(current.as_ref().unwrap(), dialog::Intent::Close);
        stale.directory_scope.generation += 1;
        let before = current.clone();
        handle(&messages, &people, &mut current, stale);
        assert_eq!(current, before);
        messages.scope.provenance = message::Provenance::Live;
        let intent = action(current.as_ref().unwrap(), dialog::Intent::Close);
        handle(&messages, &people, &mut current, intent);
        assert_eq!(current, before);
    }
}
