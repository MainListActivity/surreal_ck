//! Separate, memory-only settings controller for the design preview.
use crate::{
    collaboration_message::model as message, collaboration_settings_dialogs::model as settings,
    message_demo,
};

pub fn route(
    messages: &mut message::ScreenData,
    page: &mut Option<settings::Page>,
    intent: message::ScopedIntent,
) {
    if messages.scope != intent.scope || messages.scope.provenance != message::Provenance::Example {
        return;
    }
    if page.is_some() {
        return;
    }
    match intent.action {
        message::Intent::OpenTool(message::Tool::Settings) => {
            *page = Some(settings::Page::Settings);
        }
        _ => message_demo::handle(messages, intent),
    }
}

pub fn handle(
    messages: &mut message::ScreenData,
    page: &mut Option<settings::Page>,
    intent: settings::ScopedIntent,
) {
    if messages.scope != intent.scope
        || messages.scope.provenance != message::Provenance::Example
        || page.is_none()
    {
        return;
    }
    match intent.action {
        settings::Intent::Close => *page = None,
        settings::Intent::SetCompact(value)
            if *page == Some(settings::Page::Settings) && messages.compact_sessions.is_some() =>
        {
            messages.compact_sessions = Some(value);
        }
        settings::Intent::SetEnterSends(value)
            if *page == Some(settings::Page::Settings) && messages.send_on_enter.is_some() =>
        {
            messages.send_on_enter = Some(value);
        }
        settings::Intent::About if *page == Some(settings::Page::Settings) => {
            *page = Some(settings::Page::About);
        }
        settings::Intent::Diagnostics if *page == Some(settings::Page::About) => {
            *page = Some(settings::Page::Diagnostics);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(messages: &mut message::ScreenData, page: &mut Option<settings::Page>) {
        let scope = messages.scope.clone();
        route(
            messages,
            page,
            message::ScopedIntent {
                scope,
                action: message::Intent::OpenTool(message::Tool::Settings),
            },
        );
    }

    fn action(messages: &message::ScreenData, action: settings::Intent) -> settings::ScopedIntent {
        settings::ScopedIntent {
            scope: messages.scope.clone(),
            action,
        }
    }

    #[test]
    fn preference_is_a_local_display_value_and_restores_after_close() {
        let mut messages = message_demo::data(false);
        let before = messages.clone();
        let mut page = None;
        open(&mut messages, &mut page);
        assert_eq!(page, Some(settings::Page::Settings));
        let intent = action(&messages, settings::Intent::SetCompact(true));
        handle(&mut messages, &mut page, intent);
        assert_eq!(messages.compact_sessions, Some(true));
        let intent = action(&messages, settings::Intent::SetEnterSends(false));
        handle(&mut messages, &mut page, intent);
        assert_eq!(messages.send_on_enter, Some(false));
        let intent = action(&messages, settings::Intent::Close);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, None);
        assert_eq!(messages.conversations, before.conversations);
        assert_eq!(messages.scope, before.scope);
        open(&mut messages, &mut page);
        let intent = action(&messages, settings::Intent::SetCompact(false));
        handle(&mut messages, &mut page, intent);
        let intent = action(&messages, settings::Intent::SetEnterSends(true));
        handle(&mut messages, &mut page, intent);
        let intent = action(&messages, settings::Intent::Close);
        handle(&mut messages, &mut page, intent);
        assert_eq!(messages, before);
    }

    #[test]
    fn scope_and_unknown_values_never_become_confirmed() {
        let mut messages = message_demo::data(true);
        let mut page = None;
        open(&mut messages, &mut page);
        let mut stale = action(&messages, settings::Intent::SetCompact(true));
        stale.scope.generation += 1;
        handle(&mut messages, &mut page, stale);
        assert_eq!(messages.compact_sessions, Some(false));
        messages.compact_sessions = None;
        messages.send_on_enter = None;
        let intent = action(&messages, settings::Intent::SetCompact(true));
        handle(&mut messages, &mut page, intent);
        let intent = action(&messages, settings::Intent::SetEnterSends(true));
        handle(&mut messages, &mut page, intent);
        assert_eq!(
            (messages.compact_sessions, messages.send_on_enter),
            (None, None)
        );
        messages.scope.provenance = message::Provenance::Live;
        let before = messages.clone();
        let intent = action(&messages, settings::Intent::Close);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, Some(settings::Page::Settings));
        assert_eq!(messages, before);
    }

    #[test]
    fn about_and_diagnostics_are_only_navigation_without_external_reads() {
        let mut messages = message_demo::data(true);
        let before = messages.clone();
        let mut page = None;
        open(&mut messages, &mut page);
        let intent = action(&messages, settings::Intent::Diagnostics);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, Some(settings::Page::Settings));
        let intent = action(&messages, settings::Intent::About);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, Some(settings::Page::About));
        let intent = action(&messages, settings::Intent::Diagnostics);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, Some(settings::Page::Diagnostics));
        let intent = action(&messages, settings::Intent::Close);
        handle(&mut messages, &mut page, intent);
        assert_eq!(page, None);
        assert_eq!(messages, before);
    }
}
