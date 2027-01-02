//! Presentation adapter for the existing authenticated member directory.
//! Does not read the network, change scope, start a conversation or mutate members.
use super::*;
use crate::collaboration_contacts::{self as screen, model as vm};
use crate::first_screen::Page;
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Mount {
    epoch: u64,
    workspace: Option<String>,
    member: Option<String>,
    signed_in: bool,
}

impl Mount {
    fn current(state: &IdentityViewState) -> Self {
        let workspace = state
            .directory
            .selected_slug
            .clone()
            .filter(|_| state.signed_in);
        // Only a member ID already verified by the existing chat state may
        // resolve the account. A name, email or first row is not identity.
        #[cfg(not(feature = "experimental-enterprise-signaling"))]
        let member = None;
        #[cfg(feature = "experimental-enterprise-signaling")]
        let member = state
            .directory
            .members
            .iter()
            .find(|row| !row.id.is_empty() && state.chat.is_local(&row.id))
            .map(|row| row.id.clone())
            .filter(|_| state.signed_in && state.phase == Phase::Ready);
        Self {
            epoch: state.epoch,
            workspace,
            member,
            signed_in: state.signed_in,
        }
    }

    fn scope(&self) -> vm::Scope {
        vm::Scope {
            account_id: self
                .member
                .clone()
                .map_or(vm::MemberId::UnresolvedAccount, vm::MemberId::Live),
            workspace_id: self.workspace.clone().unwrap_or_default(),
            generation: self.epoch,
            provenance: vm::Provenance::Live,
        }
    }

    fn accepts(&self, state: &IdentityViewState, intent: &vm::ScopedIntent) -> bool {
        intent.scope == self.scope() && Self::current(state) == *self
    }
}

fn contact(member: &DirectoryMember) -> vm::Contact {
    vm::Contact {
        id: vm::MemberId::Live(member.id.clone()),
        name: member.name.clone(),
        job: None, // directory roles are not job titles
        email: Some(member.email.clone()),
        pending: member.pending,
        picture: None,
    }
}

#[cfg(test)]
fn project(state: &IdentityViewState, mount: &Mount, query: String) -> vm::ScreenData {
    project_for(state, mount, query, false)
}
fn project_for(
    state: &IdentityViewState,
    mount: &Mount,
    query: String,
    english: bool,
) -> vm::ScreenData {
    let current = Mount::current(state) == *mount;
    let has_snapshot =
        current && state.signed_in && state.phase == Phase::Ready && mount.workspace.is_some();
    let phase = if !current || !state.signed_in && !state.busy() {
        vm::ReadPhase::Unavailable
    } else if state.busy() {
        vm::ReadPhase::Loading
    } else if state.directory.member_read_failed || state.directory_switch_failed {
        vm::ReadPhase::Failed
    } else if has_snapshot {
        vm::ReadPhase::Ready
    } else {
        vm::ReadPhase::Unavailable
    };
    let account = mount
        .member
        .as_ref()
        .and_then(|id| state.directory.members.iter().find(|row| &row.id == id))
        .map_or_else(
            || vm::Contact {
                id: vm::MemberId::UnresolvedAccount,
                name: crate::lang::known_for(english, "当前账号").to_owned(),
                job: None,
                email: None,
                pending: false,
                picture: None,
            },
            contact,
        );
    let contacts: Vec<_> = if has_snapshot {
        state.directory.members.iter().map(contact).collect()
    } else {
        Vec::new()
    };
    let summary = summary_of(state, state.signed_in || identity_available());
    let workspace_label = match phase {
        vm::ReadPhase::Ready | vm::ReadPhase::Unavailable | vm::ReadPhase::Loading => {
            Some(summary.workspace_line_for(english))
        }
        _ => summary.workspace,
    };
    let empty_detail = if matches!(phase, vm::ReadPhase::Ready | vm::ReadPhase::Unavailable)
        && contacts.is_empty()
    {
        Some(
            crate::first_screen::members_empty_for(
                &summary_of(state, state.signed_in || identity_available()),
                english,
            )
            .1,
        )
    } else {
        None
    };
    vm::ScreenData {
        scope: mount.scope(),
        account,
        phase,
        has_snapshot,
        contacts,
        query,
        unread_total: None,
        account_online: None,
        notice: None,
        workspace_label,
        empty_detail,
    }
}

/// The target must still be a member in the current scope when opened or used.
/// Stale directory snapshots cannot initiate an action.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Selection {
    pub(super) epoch: u64,
    workspace: String,
    id: String,
}

impl Selection {
    pub(super) fn new(state: &IdentityViewState, id: String) -> Option<Self> {
        let target = Self {
            epoch: state.epoch,
            workspace: state.directory.selected_slug.clone()?,
            id,
        };
        target.member(state)?;
        Some(target)
    }

    pub(super) fn member(&self, state: &IdentityViewState) -> Option<DirectoryMember> {
        if self.id.is_empty()
            || self.epoch != state.epoch
            || !state.signed_in
            || state.phase != Phase::Ready
            || state.directory.member_read_failed
            || state.directory_switch_failed
            || state.directory.selected_slug.as_ref() != Some(&self.workspace)
        {
            return None;
        }
        let mut matches = state
            .directory
            .members
            .iter()
            .filter(|member| member.id == self.id);
        let member = matches.next()?;
        matches.next().is_none().then(|| member.clone())
    }
}

pub(super) fn selected_member(
    state: &IdentityViewState,
    selected: Option<Selection>,
) -> Option<DirectoryMember> {
    selected?.member(state)
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
pub(super) fn profile_fields(
    state: Signal<IdentityViewState>,
    selected: Signal<Option<Selection>>,
) -> View {
    ui::card()
        .child(
            text(move || {
                selected_member(&state.get(), selected.get())
                    .map(|member| member.name)
                    .unwrap_or_default()
            })
            .font_weight(FontWeight::BOLD),
        )
        .child(text(move || {
            selected_member(&state.get(), selected.get())
                .map(|member| member.email)
                .unwrap_or_default()
        }))
        .child(ui::note(move || {
            selected_member(&state.get(), selected.get())
                .map(|member| {
                    if member.admin {
                        crate::lang::known("管理员").into()
                    } else {
                        crate::lang::known("成员").into()
                    }
                })
                .unwrap_or_default()
        }))
}

pub(super) fn formal_panel(
    state: Signal<IdentityViewState>,
    query: Signal<String>,
    account_open: Signal<bool>,
    visible: impl Fn() -> bool + Copy + 'static,
    navigate: impl Fn(Page) + Copy + 'static,
    select: impl Fn(Selection) + Copy + 'static,
) -> impl IntoElement {
    let current_identity = signal((
        state.get_untracked().epoch,
        state.get_untracked().directory.selected_slug,
    ));
    effect(move || {
        let current = state.get();
        let scope = (current.epoch, current.directory.selected_slug);
        if current_identity.get_untracked() != scope {
            query.set(String::new());
            current_identity.set(scope);
        }
    });
    view().flex_1().min_h(px(0.)).child(each(
        move || {
            visible()
                .then(|| Mount::current(&state.get()))
                .into_iter()
                .collect::<Vec<_>>()
        },
        |mount: &Mount| mount.clone(),
        move |mount, _| {
            let key = mount.get_untracked();
            let data = signal(project_for(
                &state.get_untracked(),
                &key,
                query.get_untracked(),
                crate::lang::english(),
            ));
            let update = key.clone();
            effect(move || {
                let snapshot = state.get();
                if Mount::current(&snapshot) != update || !visible() {
                    return;
                }
                let next = project_for(&snapshot, &update, query.get(), crate::lang::english());
                if next != data.get_untracked() {
                    data.set(next);
                }
            });
            let dispatch = Rc::new(move |intent: vm::ScopedIntent| {
                let snapshot = state.get_untracked();
                if !visible() || !key.accepts(&snapshot, &intent) {
                    return;
                }
                match intent.action {
                    vm::Intent::Search(value) => query.set(value),
                    vm::Intent::OpenProfile(vm::MemberId::Live(id)) => {
                        if let Some(target) = Selection::new(&snapshot, id) {
                            select(target);
                        }
                    }
                    vm::Intent::OpenAccount | vm::Intent::ReadAgain => {
                        // No independent read-only member reload exists in the
                        // current host. Only open its explicit workspace chooser.
                        account_open.set(true);
                    }
                    vm::Intent::Navigate(target) => navigate(match target {
                        vm::Destination::Messages => Page::Messages,
                        vm::Destination::Meetings => Page::Meeting,
                        vm::Destination::Contacts => Page::Members,
                        vm::Destination::Files => Page::Files,
                        vm::Destination::Settings => Page::Settings,
                    }),
                    _ => {}
                }
            });
            screen::screen(
                screen::Presentation::new(data, dispatch, |_| None)
                    .with_empty_icon(|| ui::icons::Icon::People.src(ui::icons::MUTED)),
            )
        },
    ))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn fixture() -> IdentityViewState {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.epoch = 7;
    state.directory.selected_slug = Some("example-workspace".into());
    state.directory.workspaces.push(WorkspaceChoice {
        pending: false,
        slug: "example-workspace".into(),
        name: "合成工作区".into(),
        role: "成员",
    });
    for (index, name) in [
        "林小满",
        "陈宇",
        "许知夏",
        "陆远",
        "苏晴",
        "周子航",
        "方圆",
        "沈言",
        "顾念",
    ]
    .into_iter()
    .enumerate()
    {
        state.directory.members.push(DirectoryMember {
            id: format!("example-member-{index}"),
            name: name.into(),
            email: format!("member-{index}@example.invalid"),
            pending: index == 8,
            admin: index == 3,
        });
    }
    state
}

#[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
pub(super) fn formal_fixture() -> impl IntoElement {
    // Isolated real presentation adapter: no auth worker or actual authority.
    let mut source = fixture();
    if std::env::args().any(|arg| arg == "--formal-empty") {
        source.directory.members.clear();
    }
    if std::env::args().any(|arg| arg == "--formal-failed") {
        source.directory.members.clear();
        source.directory.selected_slug = None;
        source.directory.member_read_failed = true;
    }
    let state = signal(source);
    let selected = signal(None::<Selection>);
    let account_open = signal(false);
    view()
        .flex_1()
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 正式通讯录夹具 · 不连接真实成员").text_size(px(12.))),
        )
        // The standalone fixture has no App dialog portal. Keep operation
        // receipts below the independent marker instead of covering it.
        .child(when(
            move || account_open.get(),
            move || {
                ui::card()
                    .child(text("示例 · 已打开工作区选择入口，未实际切换。"))
                    .child(ui::secondary(
                        "关闭",
                        || false,
                        move || account_open.set(false),
                    ))
            },
        ))
        .child(when(
            move || selected_member(&state.get(), selected.get()).is_some(),
            move || {
                profile_fields(state, selected)
                    .child(text("示例 · 未连接真实成员"))
                    .child(ui::secondary(
                        "关闭资料卡",
                        || false,
                        move || selected.set(None),
                    ))
            },
        ))
        .child(formal_panel(
            state,
            signal(String::new()),
            account_open,
            || true,
            |page| {
                if std::env::args().any(|arg| arg == "--language-from-host") {
                    eprintln!("locale-route:{page:?}");
                }
            },
            move |target| selected.set(Some(target)),
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projection_preserves_distinct_members_and_real_email_search() {
        let mut source = fixture();
        source.directory.members[1].name = source.directory.members[0].name.clone();
        let mount = Mount::current(&source);
        let data = project(&source, &mount, "林小满".into());
        assert_eq!(data.visible().len(), 2);
        assert_ne!(data.visible()[0].id, data.visible()[1].id);
        assert_eq!(data.scope.account_id, vm::MemberId::UnresolvedAccount);
        assert!(
            data.contacts
                .iter()
                .all(|row| row.job.is_none() && row.picture.is_none())
        );
        assert!(data.unread_total.is_none() && data.account_online.is_none());
        let matched = project(&source, &mount, " MEMBER-1@EXAMPLE.INVALID ".into()).visible();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].id, vm::MemberId::Live("example-member-1".into()));
        assert!(data.contacts[8].pending);
    }

    #[test]
    fn failed_initial_read_and_stale_snapshot_are_not_empty_success() {
        let mut source = fixture();
        source.directory.members.clear();
        let mut data = project(&source, &Mount::current(&source), String::new());
        assert_eq!(data.empty_label(), "暂无成员");
        source.directory.selected_slug = None;
        source.directory.member_read_failed = true;
        data = project(&source, &Mount::current(&source), String::new());
        assert_eq!(data.phase, vm::ReadPhase::Failed);
        assert!(!data.has_snapshot);
        assert_eq!(data.empty_label(), "未能读取通讯录，请重试。");
        source = fixture();
        let previous = source.directory.clone();
        source.phase = Phase::Switch;
        source.apply(source.epoch, Event::Failed("合成切换失败".into()));
        assert_eq!(source.directory, previous);
        data = project(&source, &Mount::current(&source), String::new());
        assert!(data.has_old_data());
        assert_eq!(data.visible().len(), 9);
        assert!(Selection::new(&source, "example-member-1".into()).is_none());
    }

    #[test]
    fn selection_and_old_callbacks_require_current_scope_and_member_id() {
        let mut source = fixture();
        let mount = Mount::current(&source);
        let intent = vm::ScopedIntent {
            scope: mount.scope(),
            action: vm::Intent::OpenProfile(vm::MemberId::Live("example-member-1".into())),
        };
        assert!(mount.accepts(&source, &intent));
        let target = Selection::new(&source, "example-member-1".into()).unwrap();
        assert_eq!(
            target.member(&source).unwrap().email,
            "member-1@example.invalid"
        );
        assert!(Selection::new(&source, "陈宇".into()).is_none());
        source.epoch += 1;
        assert!(!mount.accepts(&source, &intent));
        assert!(target.member(&source).is_none());
        source.epoch -= 1;
        source.directory.selected_slug = Some("other-workspace".into());
        assert!(!mount.accepts(&source, &intent));
        assert!(target.member(&source).is_none());
        source.signed_in = false;
        assert!(project(&source, &mount, String::new()).contacts.is_empty());
    }

    #[component]
    fn SelectionFixture() -> impl IntoElement {
        let state = signal(fixture());
        let selected = signal(None::<Selection>);
        view()
            .flex_1()
            .child(formal_panel(
                state,
                signal(String::new()),
                signal(false),
                || true,
                |_| {},
                move |target| selected.set(Some(target)),
            ))
            .child(when(
                move || selected_member(&state.get(), selected.get()).is_some(),
                move || profile_fields(state, selected),
            ))
    }

    #[component]
    fn RetryFixture() -> impl IntoElement {
        let mut source = fixture();
        source.directory.members.clear();
        source.directory.selected_slug = None;
        source.directory.member_read_failed = true;
        let state = signal(source);
        let account_open = signal(false);
        view()
            .flex_1()
            .child(formal_panel(
                state,
                signal(String::new()),
                account_open,
                || true,
                |_| {},
                |_| {},
            ))
            .child(when(
                move || account_open.get(),
                || text("只打开工作区选择入口"),
            ))
    }

    #[test]
    fn real_retry_only_opens_explicit_workspace_choice() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            RetryFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("选择工作区后重试")?;
        app.press("选择工作区后重试")?;
        app.wait_for("text:只打开工作区选择入口")?;
        app.wait_for("text:未能读取通讯录，请重试。")?;
        Ok(())
    }

    #[test]
    fn real_directory_component_opens_current_member_profile_by_id() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            SelectionFixture,
        >()))
        .map_err(|e| e.to_string())?;
        app.wait_for("陈宇 · member-1@example.invalid")?;
        app.press("陈宇 · member-1@example.invalid")?;
        app.wait_for("text:member-1@example.invalid")?;
        Ok(())
    }

    #[test]
    fn english_host_directory_distinguishes_failed_read_and_keeps_names() -> Result<(), String> {
        use nsh_engine::Root;
        let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
            Root::of::<RetryFixture>(),
            true,
        ))
        .map_err(|e| e.to_string())?;
        app.wait_for("Could not load contacts. Try again.")?;
        assert!(!app.shows("No members yet"));
        app.press("Select a workspace and try again")?;
        app.wait_for("text:只打开工作区选择入口")?;
        drop(app);
        let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
            Root::of::<SelectionFixture>(),
            true,
        ))
        .map_err(|e| e.to_string())?;
        app.wait_for("role:button[Contacts]")?;
        app.wait_for("陈宇 · member-1@example.invalid")?;
        app.press("陈宇 · member-1@example.invalid")?;
        app.wait_for("text:member-1@example.invalid")?;
        Ok(())
    }
}
