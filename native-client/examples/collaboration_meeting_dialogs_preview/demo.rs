//! Synthetic preview choices and page changes. No actual meeting or media operation.
use crate::{
    collaboration_meeting::model as meeting, collaboration_meeting_dialogs::model as dialog,
    meeting_demo,
};

fn open(data: &meeting::ScreenData, title: String, camera: bool) -> Option<dialog::PreviewData> {
    if data.scope.provenance != meeting::Provenance::Example || !data.valid_for(&data.scope) {
        return None;
    }
    Some(dialog::PreviewData {
        scope: data.scope.clone(),
        account: data.account.clone(),
        page: dialog::Page::Prejoin,
        meeting_title: title,
        microphone_choice: Some(false),
        camera_choice: Some(camera),
        notice: None,
    })
}

pub fn route(
    data: &mut meeting::ScreenData,
    current: &mut Option<dialog::PreviewData>,
    intent: meeting::ScopedIntent,
) {
    if data.scope != intent.scope
        || data.scope.provenance != meeting::Provenance::Example
        || !data.valid_for(&intent.scope)
        || current.is_some()
    {
        return;
    }
    match intent.action {
        meeting::Intent::RequestCreatePrejoin if data.can_start() => {
            *current = open(data, format!("{}的快速会议", data.account.name), true);
        }
        meeting::Intent::RequestJoinPrejoin { ref draft }
            if data.can_join() && *draft == data.draft =>
        {
            *current = open(data, format!("会议 {draft}"), false);
        }
        _ => meeting_demo::handle(data, intent),
    }
}

pub fn handle(
    data: &meeting::ScreenData,
    current: &mut Option<dialog::PreviewData>,
    intent: dialog::ScopedIntent,
) {
    if data.scope != intent.scope
        || data.scope.provenance != meeting::Provenance::Example
        || !data.valid_for(&intent.scope)
        || !current
            .as_ref()
            .is_some_and(|entry| entry.valid_for(&intent.scope))
    {
        return;
    }
    if intent.action == dialog::Intent::Close {
        *current = None;
        return;
    }
    if intent.action == dialog::Intent::LeavePreview
        && current
            .as_ref()
            .is_some_and(|d| d.page == dialog::Page::MeetingPreview)
    {
        *current = None;
        return;
    }
    let Some(entry) = current.as_mut() else {
        return;
    };
    match intent.action {
        dialog::Intent::ChooseMicrophone(value) if entry.microphone_choice.is_some() => {
            entry.microphone_choice = Some(value);
        }
        dialog::Intent::ChooseCamera(value) if entry.camera_choice.is_some() => {
            entry.camera_choice = Some(value);
        }
        dialog::Intent::EnterPreview if entry.page == dialog::Page::Prejoin => {
            // Only local page state, never a join request or receipt.
            entry.page = dialog::Page::MeetingPreview;
        }
        dialog::Intent::DismissNotice => entry.notice = None,
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn primary(data: &meeting::ScreenData, action: meeting::Intent) -> meeting::ScopedIntent {
        meeting::ScopedIntent {
            scope: data.scope.clone(),
            action,
        }
    }
    fn action(data: &dialog::PreviewData, action: dialog::Intent) -> dialog::ScopedIntent {
        dialog::ScopedIntent {
            scope: data.scope.clone(),
            action,
        }
    }

    #[test]
    fn actual_example_toggles_and_preview_do_not_change_meeting_entry_or_media() {
        let mut data = meeting_demo::data();
        let before = data.clone();
        let mut current = None;
        let request = primary(&data, meeting::Intent::RequestCreatePrejoin);
        route(&mut data, &mut current, request);
        let entry = current.as_ref().unwrap();
        assert_eq!(
            (entry.page, entry.microphone_choice, entry.camera_choice),
            (dialog::Page::Prejoin, Some(false), Some(true))
        );
        let event = action(entry, dialog::Intent::ChooseMicrophone(true));
        handle(&data, &mut current, event);
        let event = action(
            current.as_ref().unwrap(),
            dialog::Intent::ChooseCamera(false),
        );
        handle(&data, &mut current, event);
        let entry = current.as_ref().unwrap();
        assert_eq!(
            (entry.microphone_choice, entry.camera_choice),
            (Some(true), Some(false))
        );
        let event = action(entry, dialog::Intent::EnterPreview);
        handle(&data, &mut current, event);
        let entry = current.as_ref().unwrap();
        assert_eq!(entry.page, dialog::Page::MeetingPreview);
        assert_eq!(
            (entry.microphone_choice, entry.camera_choice),
            (Some(true), Some(false))
        );
        let event = action(entry, dialog::Intent::LeavePreview);
        handle(&data, &mut current, event);
        assert!(current.is_none());
        assert_eq!(data, before);
    }

    #[test]
    fn unknown_choice_and_stale_scope_never_become_real_or_confirmed() {
        let mut data = meeting_demo::data();
        let mut current = None;
        let mut stale = primary(&data, meeting::Intent::RequestCreatePrejoin);
        stale.scope.generation += 1;
        route(&mut data, &mut current, stale);
        assert!(current.is_none());
        let request = primary(&data, meeting::Intent::RequestCreatePrejoin);
        route(&mut data, &mut current, request);
        current.as_mut().unwrap().camera_choice = None;
        let intent = action(
            current.as_ref().unwrap(),
            dialog::Intent::ChooseCamera(true),
        );
        handle(&data, &mut current, intent);
        assert_eq!(current.as_ref().unwrap().camera_choice, None);
        let mut stale = action(current.as_ref().unwrap(), dialog::Intent::EnterPreview);
        stale.scope.generation += 1;
        handle(&data, &mut current, stale);
        assert_eq!(current.as_ref().unwrap().page, dialog::Page::Prejoin);
        data.scope.provenance = meeting::Provenance::Live;
        let before = current.clone();
        let intent = action(current.as_ref().unwrap(), dialog::Intent::Close);
        handle(&data, &mut current, intent);
        assert_eq!(current, before);
    }

    #[test]
    fn ineligible_create_and_mutated_join_draft_do_not_open_preview() {
        let mut data = meeting_demo::data();
        let mut current = None;
        data.start_capability = meeting::EntryCapability::Unknown;
        let request = primary(&data, meeting::Intent::RequestCreatePrejoin);
        route(&mut data, &mut current, request);
        assert!(current.is_none());
        let request = primary(&data, meeting::Intent::ChangeCode("123456789".into()));
        route(&mut data, &mut current, request);
        let request = primary(
            &data,
            meeting::Intent::RequestJoinPrejoin {
                draft: "999999999".into(),
            },
        );
        route(&mut data, &mut current, request);
        assert!(current.is_none());
        let request = primary(
            &data,
            meeting::Intent::RequestJoinPrejoin {
                draft: "123456789".into(),
            },
        );
        route(&mut data, &mut current, request);
        assert_eq!(current.as_ref().unwrap().meeting_title, "会议 123456789");
        let event = action(current.as_ref().unwrap(), dialog::Intent::Close);
        handle(&data, &mut current, event);
        assert!(current.is_none());
    }
}
