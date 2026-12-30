//! The read-only file index adapter. Both surfaces use the same actor query and
//! opaque cursor from the existing encrypted index, never a message attachment
//! or a local path. The backend remains the authority for access and receipts.
use super::{Command, IdentityViewState, Phase, enterprise_chat};
use crate::{
    collaboration::{ConversationId, history::files::Cursor},
    collaboration_files::confirmed::{self as view_model, Action, Record, State},
};
use nsh_core::prelude::*;
use std::{cell::RefCell, collections::HashSet, rc::Rc, time::Duration};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Scope {
    epoch: u64,
    generation: u64,
    workspace: String,
    member: String,
    peers: Vec<String>,
    conversation: Option<ConversationId>,
}

impl Scope {
    pub(super) fn current(
        state: &IdentityViewState,
        conversation: Option<ConversationId>,
    ) -> Option<Self> {
        if !state.signed_in
            || state.phase != Phase::Ready
            || !state.directory.can_chat
            || state.directory.member_read_failed
            || state.directory_switch_failed
            || conversation
                .as_ref()
                .is_some_and(|target| state.chat.conversation_id() != Some(target))
        {
            return None;
        }
        let mut locals = state
            .directory
            .members
            .iter()
            .filter(|row| !row.id.is_empty() && state.chat.is_local(&row.id));
        let member = locals.next().map(|row| row.id.clone()).unwrap_or_default();
        if locals.next().is_some() {
            return None;
        }
        if conversation.is_some() && member.is_empty() {
            return None;
        }
        let mut peers = state
            .directory
            .members
            .iter()
            .filter(|row| !row.pending && !row.id.is_empty() && !state.chat.is_local(&row.id))
            .map(|row| row.id.clone())
            .collect::<Vec<_>>();
        peers.sort_unstable();
        // Ambiguous directory membership is not an authoritative empty list.
        if peers.windows(2).any(|ids| ids[0] == ids[1]) {
            return None;
        }
        Some(Self {
            epoch: state.epoch,
            generation: state.chat.generation,
            workspace: state
                .directory
                .selected_slug
                .clone()
                .filter(|slug| !slug.is_empty())?,
            member,
            peers,
            conversation,
        })
    }

    fn accepts(&self, state: &IdentityViewState) -> bool {
        Self::current(state, self.conversation.clone()).as_ref() == Some(self)
    }
}

pub(super) fn unavailable(state: &IdentityViewState) -> State {
    let mut data = State::default();
    if state.directory.member_read_failed || state.directory_switch_failed {
        data.phase = view_model::Phase::Failed;
        data.error = Some("无法核对当前工作区成员，文件索引未读取。请重新选择工作区。".into());
    } else if state.busy() {
        data.phase = view_model::Phase::Loading;
        data.error = None;
    } else {
        data.error = Some("当前工作区文件索引不可用，请核对账号与工作区。".into());
    }
    data
}

#[derive(Clone)]
pub(super) struct Controller {
    scope: Scope,
    pub(super) data: Signal<State>,
    revision: Signal<u64>,
    next: Rc<RefCell<Option<Cursor>>>,
    owner: Owner,
}

impl Controller {
    pub(super) fn new(scope: Scope) -> Self {
        Self {
            scope,
            data: signal(State {
                can_query: true,
                ..State::default()
            }),
            revision: signal(0),
            next: Rc::new(RefCell::new(None)),
            owner: Owner::current(),
        }
    }

    fn advance(&self) -> u64 {
        let next = self.revision.get_untracked().wrapping_add(1);
        self.revision.set(next);
        next
    }

    pub(super) fn presentation(
        &self,
        state: Signal<IdentityViewState>,
        commands: async_channel::Sender<Command>,
        active: impl Fn() -> bool + Copy + 'static,
    ) -> view_model::Presentation {
        let controller = self.clone();
        view_model::Presentation::new(
            self.data,
            Rc::new(move |action| controller.request(state, commands.clone(), active, action)),
        )
    }

    fn current(&self, source: &IdentityViewState, revision: u64, keyword: &str) -> bool {
        self.scope.accepts(source)
            && self.revision.get_untracked() == revision
            && self.data.get_untracked().query.trim() == keyword
    }

    pub(super) fn request(
        &self,
        state: Signal<IdentityViewState>,
        commands: async_channel::Sender<Command>,
        active: impl Fn() -> bool + Copy + 'static,
        action: Action,
    ) {
        if !active() || !self.scope.accepts(&state.get_untracked()) {
            return;
        }
        let mut display = self.data.get_untracked();
        let (append, debounce, before) = match action {
            Action::Search(query) => {
                display.query = query;
                display.rows.clear();
                display.has_snapshot = false;
                display.has_next = false;
                self.next.borrow_mut().take();
                (false, true, None)
            }
            Action::Refresh => {
                display.rows.clear();
                display.has_snapshot = false;
                display.has_next = false;
                self.next.borrow_mut().take();
                (false, false, None)
            }
            Action::More => {
                if display.phase != view_model::Phase::Ready || !display.has_next {
                    return;
                }
                let before = self.next.borrow().clone();
                if before.is_none() {
                    return;
                }
                (true, false, before)
            }
        };
        let keyword = display.query.trim().to_owned();
        let revision = self.advance();
        display.error = None;
        if keyword.len() > 4096 {
            display.phase = view_model::Phase::Failed;
            display.error = Some("搜索词过长，请缩短后重试。".into());
            self.data.set(display);
            return;
        }
        display.phase = view_model::Phase::Loading;
        self.data.set(display);

        // Input/button owners disappear when a request enters Loading.
        // Keep the future under the stable mounted surface owner instead.
        let owner = self.owner;
        let controller = self.clone();
        owner.run(move || {
            spawn(async move {
                if debounce {
                    timer(Duration::from_millis(260)).await;
                }
                if !active() || !controller.current(&state.get_untracked(), revision, &keyword) {
                    return;
                }
                let (reply, response) = tokio::sync::oneshot::channel();
                enterprise_chat::send_action(
                    state,
                    &commands,
                    enterprise_chat::Action::Files(
                        enterprise_chat::files::Query {
                            conversation: controller.scope.conversation.clone(),
                            text: keyword.clone(),
                            before,
                            limit: 50,
                        },
                        reply,
                    ),
                );
                let result = response
                    .await
                    .unwrap_or_else(|_| Err("文件索引读取未完成".into()));
                let source = state.get_untracked();
                if active() && controller.current(&source, revision, &keyword) {
                    controller.apply(&source, append, result);
                }
            });
        });
    }

    fn apply(
        &self,
        source: &IdentityViewState,
        append: bool,
        result: Result<enterprise_chat::files::Page, String>,
    ) {
        let mut display = self.data.get_untracked();
        let result =
            result.and_then(|page| checked_page(&self.scope, source, &display, append, page));
        match result {
            Ok((rows, next)) => {
                display.rows = rows;
                display.has_snapshot = true;
                display.has_next = next.is_some();
                display.phase = view_model::Phase::Ready;
                display.error = None;
                *self.next.borrow_mut() = next;
            }
            Err(error) => {
                // Retain an earlier page only for a bounded ordinary read
                // failure; denied/expired/unknown authority clears the rows.
                let ordinary = matches!(
                    error.as_str(),
                    "无法读取文件索引，请重新查询。原文件已保留。" | "文件索引读取未完成"
                );
                if !append || !ordinary {
                    display.rows.clear();
                    display.has_snapshot = false;
                }
                display.phase = if error == "暂未开通" {
                    view_model::Phase::Unavailable
                } else {
                    view_model::Phase::Failed
                };
                // Only known display-safe messages from the existing
                // query contract cross into UI. Do not render arbitrary
                // transport/identity diagnostics as a customer message.
                display.error = Some(match error.as_str() {
                    "暂未开通" => "当前工作区文件索引暂未开通。".into(),
                    "无法核对当前工作区成员"
                    | "文件索引不可访问，请检查会话权限或解锁系统密钥库"
                    | "无法读取文件索引，请重新查询。原文件已保留。"
                    | "登录已过期"
                    | "本机记录目录不可用"
                    | "文件索引读取未完成"
                    | "文件索引范围已失效，请重新查询。"
                    | "文件索引返回的记录无法确认，请重新查询。" => error,
                    _ => "文件索引读取失败，请核对账号与工作区后重新查询。".into(),
                });
                display.has_next = false;
                self.next.borrow_mut().take();
            }
        }
        self.data.set(display);
    }
}

fn checked_page(
    scope: &Scope,
    source: &IdentityViewState,
    display: &State,
    append: bool,
    page: enterprise_chat::files::Page,
) -> Result<(Vec<Record>, Option<Cursor>), String> {
    if !scope.accepts(source)
        || page.rows.len() > 50
        || (page.next.is_some() && page.rows.len() != 50)
    {
        return Err("文件索引范围已失效，请重新查询。".into());
    }
    let mut output = if append {
        display.rows.clone()
    } else {
        Vec::new()
    };
    let mut seen = output.iter().map(|r| r.id.clone()).collect::<HashSet<_>>();
    let keyword = display.query.trim().to_lowercase();
    for row in page.rows {
        let current = (&row.at, &row.id);
        let peer = source
            .directory
            .members
            .iter()
            .find(|member| member.id == row.peer && !member.pending);
        if row.id.is_empty()
            || row.transfer_id.is_empty()
            || row.name.is_empty()
            || !row.name.to_lowercase().contains(&keyword)
            || scope.peers.binary_search(&row.peer).is_err()
            || scope
                .conversation
                .as_ref()
                .is_some_and(|id| id != &row.conversation)
            || !seen.insert(row.id.clone())
            || output
                .last()
                .is_some_and(|last| (&last.at, &last.id) <= current)
            || peer.is_none()
        {
            return Err("文件索引返回的记录无法确认，请重新查询。".into());
        }
        output.push(Record {
            id: row.id,
            transfer_id: row.transfer_id,
            conversation: row.conversation.as_str().to_owned(),
            peer: row.peer,
            peer_name: peer.map(|member| member.name.clone()),
            sent: row.sent,
            name: row.name,
            size: row.size,
            at: row.at,
        });
    }
    Ok((output, page.next))
}

// A separate mounted owner for the file sidebar; changing panel, membership,
// identity, or conversation invalidates any outstanding response.
pub(super) fn side_surface(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
    active: impl Fn() -> bool + Copy + 'static,
    target: Option<ConversationId>,
) -> impl IntoElement {
    let key_target = target.clone();
    view().gap(px(6.)).child(each(
        move || {
            active()
                .then(|| {
                    key_target
                        .clone()
                        .and_then(|id| Scope::current(&state.get(), Some(id)))
                })
                .into_iter()
                .collect::<Vec<_>>()
        },
        |scope: &Option<Scope>| scope.clone(),
        move |scope, _| {
            let index = if let Some(scope) = scope.get_untracked() {
                let controller = Controller::new(scope);
                let display = controller.presentation(state, commands.clone(), active);
                controller.request(state, commands.clone(), active, Action::Refresh);
                display
            } else {
                let status = signal(unavailable(&state.get_untracked()));
                effect(move || {
                    let next = unavailable(&state.get());
                    if next != status.get_untracked() {
                        status.set(next);
                    }
                });
                view_model::Presentation::new(status, Rc::new(|_| {}))
            };
            view()
                .gap(px(6.))
                .child(view_model::search_box(index.clone()))
                .child(view_model::contents(index, true))
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collaboration::{Direct, history::Archive};
    use std::time::UNIX_EPOCH;
    use surreal_ck_peer_transport::transfer::TransferReceipt;

    fn source() -> IdentityViewState {
        let mut state = IdentityViewState::new(true);
        state.signed_in = true;
        state.phase = Phase::Ready;
        state.epoch = 7;
        state.directory.selected_slug = Some("synthetic-workspace".into());
        state.directory.can_chat = true;
        state.directory.members = ["b", "c", "pending"]
            .into_iter()
            .map(|id| super::super::DirectoryMember {
                id: id.into(),
                name: format!("合成成员{id}"),
                email: format!("{id}@example.invalid"),
                pending: id == "pending",
                admin: false,
            })
            .collect();
        state
    }

    #[tokio::test]
    async fn confirmed_index_paginates_real_encrypted_records_and_checks_scope() {
        let root = tempfile::tempdir().unwrap();
        let a = Direct::new("db", "a", "b", "inv").unwrap();
        let b = Direct::new("db", "a", "c", "inv").unwrap();
        let archive = Archive::isolated_ui_test_archive(root.path(), "owner", a.clone());
        let other = archive.isolated_ui_file_peer("owner", b.clone());
        archive.restore().await.unwrap();
        other.restore().await.unwrap();
        for seq in 1..=52 {
            let selected = if seq % 2 == 0 { &archive } else { &other };
            selected
                .index(vec![TransferReceipt {
                    id: format!("{seq:032x}"),
                    name: format!("pager-{seq:03}.PDF"),
                    size: 32000 + seq,
                    sent: seq % 2 == 0,
                    at: UNIX_EPOCH + Duration::from_secs(seq),
                }])
                .await
                .unwrap();
        }
        let source = source();
        let scope = Scope::current(&source, None).unwrap();
        let list = |conversation, before, text: &str| {
            archive.isolated_ui_file_page(
                "owner",
                "a",
                "db",
                vec!["b".into(), "c".into()],
                enterprise_chat::files::Query {
                    conversation,
                    before,
                    text: text.into(),
                    limit: 50,
                },
            )
        };
        let mut display = State {
            query: " pager ".into(),
            ..State::default()
        };
        let first = list(None, None, &display.query).unwrap();
        let (rows, next) = checked_page(&scope, &source, &display, false, first).unwrap();
        assert_eq!(rows.len(), 50);
        assert_eq!(rows[0].name, "pager-052.PDF");
        assert!(rows[0].sent);
        assert!(!rows[1].sent);
        assert_eq!(rows[0].size, 32052);
        assert_eq!(rows[0].conversation, a.conversation.as_str());
        assert_eq!(rows[1].conversation, b.conversation.as_str());
        display.rows = rows;
        let second = list(None, next, &display.query).unwrap();
        let (all, last) = checked_page(&scope, &source, &display, true, second).unwrap();
        assert_eq!(all.len(), 52);
        assert_eq!(all.last().unwrap().name, "pager-001.PDF");
        assert!(last.is_none());
        assert_eq!(
            all.iter().map(|row| &row.id).collect::<HashSet<_>>().len(),
            52
        );
        let only = list(Some(a.conversation), None, "").unwrap();
        assert_eq!(only.rows.len(), 26);
        assert!(only.rows.iter().all(|row| row.peer == "b"));
        let empty = list(None, None, "not found").unwrap();
        assert!(empty.rows.is_empty() && empty.next.is_none());
        let old_page = list(None, None, "pager").unwrap();
        let mut switched = source;
        switched.epoch += 1;
        switched.directory.selected_slug = Some("other-workspace".into());
        assert!(checked_page(&scope, &switched, &display, false, old_page).is_err());
        assert!(!scope.accepts(&switched));
    }

    #[test]
    fn main_range_changes_fail_closed_and_do_not_guess_a_member() {
        let mut source = source();
        let scope = Scope::current(&source, None).unwrap();
        assert!(scope.member.is_empty());
        assert_eq!(scope.peers, vec!["b".to_owned(), "c".to_owned()]);
        source.directory.members[0].pending = true;
        assert!(!scope.accepts(&source));
        source.directory.member_read_failed = true;
        assert!(Scope::current(&source, None).is_none());
        let failed = unavailable(&source);
        assert_eq!(failed.phase, view_model::Phase::Failed);
        assert!(!failed.can_query && failed.rows.is_empty());
        assert!(failed.error.unwrap().contains("无法核对"));
    }
}
