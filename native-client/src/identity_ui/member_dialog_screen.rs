//! Projection of the existing scoped directory and command gates, not an
//! authentication, meeting, or conversation implementation.
use super::{IdentityViewState, Phase, directory_screen::Selection};
#[cfg(feature = "experimental-enterprise-signaling")]
use crate::collaboration_member_dialogs::model::NewConversation;
use crate::collaboration_member_dialogs::{
    self as dialog,
    model::{Action, Person, Profile, Scope},
};
use nsh_core::prelude::*;
use std::rc::Rc;

pub(super) fn scope(state: &IdentityViewState) -> Option<Scope> {
    if !state.signed_in || state.phase != Phase::Ready {
        return None;
    }
    #[cfg(feature = "experimental-enterprise-signaling")]
    let (generation, local) = {
        let mut locals = state.directory.members.iter().filter(|member| {
            !member.id.is_empty() && !member.pending && state.chat.is_local(&member.id)
        });
        let local = locals.next().map(|member| member.id.clone());
        let local = local.filter(|id| {
            locals.next().is_none()
                && state
                    .directory
                    .members
                    .iter()
                    .filter(|member| &member.id == id)
                    .count()
                    == 1
        });
        (state.chat.generation, local)
    };
    #[cfg(not(feature = "experimental-enterprise-signaling"))]
    let (generation, local) = (0, None);
    Some(Scope {
        epoch: state.epoch,
        generation,
        workspace: state
            .directory
            .selected_slug
            .clone()
            .filter(|id| !id.is_empty())?,
        local,
    })
}

#[cfg(feature = "experimental-enterprise-signaling")]
fn eligible_target(state: &IdentityViewState, id: &str) -> bool {
    let Some(current) = scope(state) else {
        return false;
    };
    if !state.directory.can_chat || current.local.as_deref() == Some(id) {
        return false;
    }
    let Some(member) = Selection::new(state, id.to_owned()).and_then(|chosen| chosen.member(state))
    else {
        return false;
    };
    if member.pending {
        return false;
    }
    let mut allowed = state
        .directory
        .chat_members
        .iter()
        .filter(|row| row.id == id);
    allowed.next().is_some_and(|row| !row.pending) && allowed.next().is_none()
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(super) fn can_invite_now(state: &IdentityViewState, id: &str) -> bool {
    state.chat.can_choose()
        && scope(state).is_some_and(|current| current.local.is_some())
        && eligible_target(state, id)
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(super) fn can_contact(state: &IdentityViewState, id: &str) -> bool {
    state.chat.can_contact()
        && eligible_target(state, id)
        && (!state.chat.can_choose() || can_invite_now(state, id))
}

fn profile_data(
    state: &IdentityViewState,
    expected: &Scope,
    selected: &Selection,
    can_meeting: impl Fn(&super::DirectoryMember) -> bool,
) -> Profile {
    let current = scope(state);
    let member = (current.as_ref() == Some(expected))
        .then(|| selected.member(state))
        .flatten();
    let Some(member) = member else {
        return Profile {
            scope: expected.clone(),
            person: Person {
                id: String::new(),
                name: String::new(),
                email: String::new(),
                pending: false,
                admin: false,
                eligible: false,
            },
            workspace: None,
            is_self: false,
            can_message: false,
            can_meeting: false,
            hint: Some("成员资料范围已失效。".into()),
        };
    };
    let is_self = expected.local.as_ref() == Some(&member.id);
    #[cfg(feature = "experimental-enterprise-signaling")]
    let can_message = can_contact(state, &member.id);
    #[cfg(not(feature = "experimental-enterprise-signaling"))]
    let can_message = false;
    let can_meeting = !is_self && !member.pending && can_meeting(&member);
    let workspace = state
        .directory
        .workspaces
        .iter()
        .find(|item| item.slug == expected.workspace)
        .map(|item| item.name.clone());
    let hint = if is_self {
        None
    } else if member.pending {
        Some("待加入成员，不可发起私聊邀请或会议。".into())
    } else if expected.local.is_none() && can_message {
        Some("本人身份待核实；发消息将先连接核实，不会向本人发出邀请。".into())
    } else if expected.local.is_none() {
        Some("当前本人身份未核实，聊天能力不可用。".into())
    } else if !can_message && !can_meeting {
        Some("当前连接不可发起新的私聊或会议。".into())
    } else if !can_message {
        Some("当前连接不可发起新的私聊。".into())
    } else if !can_meeting {
        Some("当前会议能力不可用。".into())
    } else {
        None
    };
    Profile {
        scope: expected.clone(),
        person: Person {
            id: member.id,
            name: member.name,
            email: member.email,
            pending: member.pending,
            admin: member.admin,
            eligible: can_message,
        },
        workspace,
        is_self,
        can_message,
        can_meeting,
        hint,
    }
}

/// The profile is keyed by the current identity, chat generation and selected
/// member ID; a late press from a former native modal cannot act on a new one.
pub(super) fn profile_surface(
    state: Signal<IdentityViewState>,
    selected: Signal<Option<Selection>>,
    visible: impl Fn() -> bool + Copy + 'static,
    marker: bool,
    can_meeting: impl Fn(&super::DirectoryMember) -> bool + Copy + 'static,
    handle: Rc<dyn Fn(Selection, Action)>,
) -> impl IntoElement {
    each(
        move || {
            let current = state.get();
            if !visible() {
                return Vec::new();
            }
            selected
                .get()
                .and_then(|target| {
                    target.member(&current)?;
                    Some((scope(&current)?, target))
                })
                .into_iter()
                .collect::<Vec<_>>()
        },
        |key| key.clone(),
        move |key, _| {
            let handle = handle.clone();
            let read = move || {
                let (scope, target) = key.get();
                profile_data(&state.get(), &scope, &target, can_meeting)
            };
            let dispatch = Rc::new(move |intent_scope: Scope, action| {
                let (expected, target) = key.get_untracked();
                let current = state.get_untracked();
                if !visible()
                    || intent_scope != expected
                    || scope(&current).as_ref() != Some(&expected)
                    || selected.get_untracked().as_ref() != Some(&target)
                {
                    return;
                }
                let data = profile_data(&current, &expected, &target, can_meeting);
                let accepted = match &action {
                    Action::Close => true,
                    Action::Account => data.is_self,
                    Action::Invite(id) => data.can_message && data.person.id == *id,
                    Action::Meeting(id) => data.can_meeting && data.person.id == *id,
                    #[cfg(feature = "experimental-enterprise-signaling")]
                    _ => false,
                };
                if accepted {
                    handle(target, action);
                }
            });
            dialog::profile(read, marker, dispatch)
        },
    )
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(super) fn new_data(
    state: &IdentityViewState,
    expected: &Scope,
    query: String,
    can_connect: bool,
) -> NewConversation {
    let current = scope(state);
    let mut seen = std::collections::HashSet::new();
    let duplicate_or_invalid = state
        .directory
        .members
        .iter()
        .any(|member| member.id.is_empty() || !seen.insert(&member.id));
    let failure = if current.as_ref() != Some(expected) {
        Some("当前成员范围已失效。".into())
    } else if state.directory.member_read_failed
        || state.directory_switch_failed
        || duplicate_or_invalid
    {
        Some("无法核对当前工作区成员，请重新选择工作区后重试。".into())
    } else if !state.directory.can_chat {
        Some("当前工作区暂不可发起团队会话。".into())
    } else {
        None
    };
    let status = if failure.is_none() && expected.local.is_none() {
        Some("当前本人身份尚未核实，请先连接团队会话。".into())
    } else if failure.is_none() && !state.chat.can_choose() {
        Some("当前连接不可新建私聊，请查看连接设置。".into())
    } else {
        None
    };
    let people = if failure.is_none() && expected.local.is_some() {
        state
            .directory
            .members
            .iter()
            .filter(|member| expected.local.as_ref() != Some(&member.id))
            .map(|member| Person {
                id: member.id.clone(),
                name: member.name.clone(),
                email: member.email.clone(),
                pending: member.pending,
                admin: member.admin,
                eligible: can_invite_now(state, &member.id),
            })
            .collect()
    } else {
        Vec::new()
    };
    NewConversation {
        scope: expected.clone(),
        people,
        query,
        failure: failure.clone(),
        status,
        can_connect: failure.is_none() && can_connect,
        settings: current.as_ref() == Some(expected)
            && state.directory.can_chat
            && failure.is_none(),
        can_retry_directory: current.as_ref() == Some(expected)
            && (state.directory.member_read_failed
                || state.directory_switch_failed
                || duplicate_or_invalid),
    }
}

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-signaling"
))]
pub(super) fn formal_fixture() -> impl IntoElement {
    use super::{directory_screen, enterprise_chat};
    if std::env::args().any(|arg| arg == "--hover-diagnostic") {
        provide_context(crate::collaboration_contacts::D06HoverDiagnostic);
    }
    let state = signal(enterprise_chat::member_fixture_source(true));
    let selected = signal(None::<Selection>);
    let account = signal(false);
    let (commands, events) = async_channel::unbounded();
    spawn(async move {
        while let Ok(command) = events.recv().await {
            if let super::Command::Chat(epoch, generation, enterprise_chat::Action::Invite(id)) =
                command
            {
                eprintln!("member-dialog-fixture:invite={epoch}:{generation}:{id}:synthetic-only");
            }
        }
    });
    let action = Rc::new(move |target: Selection, action| {
        let current = state.get_untracked();
        if let Some(member) = target.member(&current) {
            match action {
                Action::Invite(id) if can_invite_now(&current, &id) && member.id == id => {
                    selected.set(None);
                    enterprise_chat::send_action(
                        state,
                        &commands,
                        enterprise_chat::Action::Invite(id),
                    );
                }
                Action::Meeting(id) if id == member.id => {
                    selected.set(None);
                    eprintln!("member-dialog-fixture:meeting={id}:synthetic-only");
                }
                Action::Account => {
                    selected.set(None);
                    account.set(true);
                }
                Action::Close => selected.set(None),
                _ => {}
            }
        }
    });
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式成员弹层夹具 · 不连接真实成员").text_size(px(12.))),
        )
        .child(directory_screen::formal_panel(
            state,
            signal(String::new()),
            account,
            || true,
            |_| {},
            move |target| {
                if let Some(member) = target.member(&state.get_untracked()) {
                    eprintln!("member-dialog-fixture:open=profile:{}", member.id);
                    selected.set(Some(target));
                }
            },
        ))
        .child(profile_surface(
            state,
            selected,
            || true,
            true,
            move |member| !member.pending && !state.get_untracked().chat.is_local(&member.id),
            action,
        ))
        .child(when(
            move || account.get(),
            || text("示例 · 打开真实账号入口路由，未连接真实账号"),
        ))
}

#[cfg(all(test, feature = "experimental-enterprise-signaling"))]
mod tests {
    use super::super::{directory_screen, enterprise_chat};
    use super::*;

    #[test]
    fn member_projection_is_id_based_and_rejects_unknown_pending_and_stale_identity() {
        let source = enterprise_chat::member_fixture_source(true);
        let key = scope(&source).unwrap();
        assert_eq!(key.local.as_deref(), Some("example-member-3"));
        assert!(!can_invite_now(&source, "example-member-3"));
        assert!(!can_invite_now(&source, "example-member-8"));
        assert!(!can_invite_now(&source, "林小满"));
        assert!(can_invite_now(&source, "example-member-1"));
        let profile = profile_data(
            &source,
            &key,
            &Selection::new(&source, "example-member-1".into()).unwrap(),
            |_| false,
        );
        assert_eq!(profile.person.email, "member-1@example.invalid");
        assert!(profile.can_message && !profile.is_self && !profile.can_meeting);
        let own = profile_data(
            &source,
            &key,
            &Selection::new(&source, "example-member-3".into()).unwrap(),
            |_| true,
        );
        assert!(own.is_self && !own.can_message && !own.can_meeting);
        let pending = profile_data(
            &source,
            &key,
            &Selection::new(&source, "example-member-8".into()).unwrap(),
            |_| true,
        );
        assert!(!pending.can_message && !pending.can_meeting && pending.person.pending);
        let list = new_data(&source, &key, "member-1@example.invalid".into(), false);
        assert_eq!(list.matches().len(), 1);
        assert!(list.matches()[0].eligible);
        let list = new_data(&source, &key, "member-3@example.invalid".into(), false);
        assert_eq!(list.empty_text(), Some("没有匹配的成员"));
        let unknown = enterprise_chat::member_fixture_source(false);
        let unknown_key = scope(&unknown).unwrap();
        assert!(unknown_key.local.is_none());
        assert!(!can_invite_now(&unknown, "example-member-1"));
        let data = new_data(&unknown, &unknown_key, "".into(), true);
        assert!(data.can_connect && data.matches().is_empty() && data.empty_text().is_none());
        let mut stale = source.clone();
        stale.epoch += 1;
        let old = new_data(&stale, &key, "".into(), false);
        assert!(old.failure.is_some() && old.matches().is_empty() && old.empty_text().is_none());
        let mut failed = source;
        failed.directory.member_read_failed = true;
        let data = new_data(&failed, &key, "".into(), false);
        assert!(data.failure.is_some() && data.can_retry_directory && data.empty_text().is_none());
        assert!(!can_invite_now(&failed, "example-member-1"));
    }

    #[component]
    fn ProfileDialogFixture() -> impl IntoElement {
        let state = signal(enterprise_chat::member_fixture_source(true));
        let selected = signal(None::<Selection>);
        let account = signal(false);
        let (commands, events) = async_channel::unbounded();
        let receipt = signal(String::new());
        spawn(async move {
            while let Ok(command) = events.recv().await {
                if let super::super::Command::Chat(
                    epoch,
                    generation,
                    enterprise_chat::Action::Invite(id),
                ) = command
                {
                    receipt.set(format!("资料邀请命令:{epoch}:{generation}:{id}"));
                }
            }
        });
        let action = Rc::new(move |target: Selection, action| {
            let current = state.get_untracked();
            match action {
                Action::Invite(id)
                    if target
                        .member(&current)
                        .is_some_and(|member| member.id == id)
                        && can_invite_now(&current, &id) =>
                {
                    selected.set(None);
                    enterprise_chat::send_action(
                        state,
                        &commands,
                        enterprise_chat::Action::Invite(id),
                    );
                }
                Action::Account => {
                    selected.set(None);
                    account.set(true);
                }
                Action::Close => selected.set(None),
                _ => {}
            }
        });
        view()
            .flex_1()
            .child(directory_screen::formal_panel(
                state,
                signal(String::new()),
                account,
                || true,
                |_| {},
                move |target| selected.set(Some(target)),
            ))
            .child(profile_surface(
                state,
                selected,
                || true,
                false,
                |_| false,
                action,
            ))
            .child(text(move || receipt.get()))
            .child(text(move || {
                if account.get() {
                    "已打开账号入口"
                } else {
                    ""
                }
            }))
    }

    #[test]
    fn formal_profile_native_actions_preserve_self_and_pending_guard() -> Result<(), String> {
        use nsh_engine::{EngineConfig, Root};
        let mut app =
            nsh_testing::Headless::start(EngineConfig::new(Root::of::<ProfileDialogFixture>()))
                .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(1440.), px(900.)))?;
        app.press("陆远 · member-3@example.invalid")?;
        app.wait_for("个人设置")?;
        assert!(!app.shows("发消息"));
        app.press("个人设置")?;
        app.wait_for("text:已打开账号入口")?;
        app.press("顾念 · member-8@example.invalid")?;
        app.wait_for("text:待加入成员，不可发起私聊邀请或会议。")?;
        let _ = app.press("发消息");
        assert!(!app.shows("text:资料邀请命令:7:4:example-member-8"));
        app.press("关闭资料卡")?;
        app.press("林小满 · member-0@example.invalid")?;
        app.wait_for("text:member-0@example.invalid")?;
        app.press("发消息")?;
        app.wait_for("text:资料邀请命令:7:4:example-member-0")?;
        Ok(())
    }
}
