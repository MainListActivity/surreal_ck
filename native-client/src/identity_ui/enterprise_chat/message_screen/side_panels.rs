//! Presentation of the current verified direct conversation. The host retains
//! identity, membership and existing connect/file ownership.
use super::super::{Action, Command, IdentityViewState, search, send_action};
use super::{Mount, vm};
use crate::collaboration_panels::model as pane;
use nsh_core::prelude::*;
use std::{cell::RefCell, rc::Rc, time::Duration};

fn snapshot(phase: vm::ReadPhase) -> pane::Snapshot {
    pane::Snapshot {
        phase,
        has_snapshot: phase == vm::ReadPhase::Ready,
    }
}

pub(super) fn initial(mount: &Mount, messages: &vm::ScreenData) -> pane::PanelData {
    let current = messages
        .selected()
        .filter(|conversation| mount.owns(&conversation.id));
    let members = current
        .map(|conversation| {
            conversation
                .members
                .iter()
                .filter(|person| !person.id.is_empty())
                .cloned()
                // The real directory provides name and member ID, not a job title.
                .map(|person| pane::Member { person, job: None })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let member_count = current.and_then(|conversation| {
        conversation
            .member_count
            .filter(|count| *count == members.len())
    });
    let details = snapshot(if member_count.is_some() {
        vm::ReadPhase::Ready
    } else {
        vm::ReadPhase::Unavailable
    });
    pane::PanelData {
        scope: mount.scope(),
        conversation_id: mount.conversation.clone().unwrap_or_default(),
        kind: None,
        details,
        // Current transport is not a conversation-file index.
        files: snapshot(vm::ReadPhase::Unavailable),
        history: snapshot(if current.is_some() {
            vm::ReadPhase::Ready
        } else {
            vm::ReadPhase::Unavailable
        }),
        can_open_member: false,
        can_open_connection_settings: current.is_some(),
        can_open_files: true,
        pinned: current.and_then(|conversation| conversation.pinned),
        muted: current.and_then(|conversation| conversation.muted),
        activity_writable: current.is_some_and(|conversation| conversation.activity_writable),
        connection_note: current.and_then(|conversation| conversation.connection_note.clone()),
        member_count,
        members,
        file_rows: Vec::new(),
        history_rows: Vec::new(),
        history_search_available: current.is_some(),
        history_searched: false,
        history_has_next: false,
        query: String::new(),
        notice: None,
    }
}

pub(super) fn refresh_details(
    panel: &mut pane::PanelData,
    mount: &Mount,
    messages: &vm::ScreenData,
) {
    let fresh = initial(mount, messages);
    if !panel.valid_for(&fresh.scope, &fresh.conversation_id) {
        *panel = fresh;
        return;
    }
    // Refresh only authoritative membership, not a user's open presentation.
    // Search state remains separate from the message window.
    panel.details = fresh.details;
    panel.member_count = fresh.member_count;
    panel.members = fresh.members;
    panel.can_open_connection_settings = fresh.can_open_connection_settings;
    panel.pinned = fresh.pinned;
    panel.muted = fresh.muted;
    panel.activity_writable = fresh.activity_writable;
    panel.connection_note = fresh.connection_note;
    panel.history_search_available = fresh.history_search_available;
    if let Some(conversation) = messages.selected() {
        for hit in &mut panel.history_rows {
            hit.can_locate = conversation
                .messages
                .iter()
                .any(|row| row.id == hit.message_id);
        }
    }
}

pub(super) fn clear_open_state(panel: &mut pane::PanelData, kind: Option<pane::PanelKind>) {
    panel.kind = kind;
    panel.notice = None;
    panel.query.clear();
    panel.history_rows.clear();
    panel.history_searched = false;
    panel.history_has_next = false;
    panel.history = snapshot(if panel.history_search_available {
        vm::ReadPhase::Ready
    } else {
        vm::ReadPhase::Unavailable
    });
}

// One controller per verified identity/conversation mount. Cursors are opaque
// archive values, not reconstructed from the visible message window.
#[derive(Clone)]
pub(super) struct Panels {
    pub(super) data: Signal<pane::PanelData>,
    revision: Signal<u64>,
    next: Rc<RefCell<Option<search::Cursor>>>,
    history_ref: ElementRef,
    owner: Owner,
}

impl Panels {
    pub(super) fn new(mount: &Mount, messages: &vm::ScreenData) -> Self {
        Self {
            data: signal(initial(mount, messages)),
            revision: signal(0),
            next: Rc::new(RefCell::new(None)),
            history_ref: element_ref(),
            owner: Owner::current(),
        }
    }

    pub(super) fn history_ref(&self) -> ElementRef {
        self.history_ref
    }

    fn advance(&self) -> u64 {
        let revision = self.revision.get_untracked().wrapping_add(1);
        self.revision.set(revision);
        revision
    }

    pub(super) fn open(&self, kind: Option<pane::PanelKind>) {
        self.advance();
        self.next.borrow_mut().take();
        let mut panel = self.data.get_untracked();
        clear_open_state(&mut panel, kind);
        self.data.set(panel);
    }

    pub(super) fn accepts(&self, mount: &Mount, intent: &pane::ScopedIntent) -> bool {
        mount.owns(&intent.conversation_id)
            && self
                .data
                .get_untracked()
                .valid_for(&intent.scope, &intent.conversation_id)
    }

    fn current_request(
        &self,
        state: &IdentityViewState,
        mount: &Mount,
        revision: u64,
        keyword: &str,
    ) -> bool {
        let panel = self.data.get_untracked();
        Mount::current(state).as_ref() == Some(mount)
            && self.revision.get_untracked() == revision
            && panel.kind == Some(pane::PanelKind::History)
            && panel.history_search_available
            && panel.valid_for(&mount.scope(), mount.conversation.as_deref().unwrap_or(""))
            && panel.query.trim() == keyword
    }

    pub(super) fn search(
        &self,
        state: Signal<IdentityViewState>,
        mount: Mount,
        commands: async_channel::Sender<Command>,
        visible: impl Fn() -> bool + Copy + 'static,
        request: SearchRequest,
    ) {
        let source = state.get_untracked();
        let mut panel = self.data.get_untracked();
        if !visible()
            || Mount::current(&source).as_ref() != Some(&mount)
            || panel.kind != Some(pane::PanelKind::History)
            || !panel.history_search_available
            || !mount.owns(&panel.conversation_id)
        {
            return;
        }
        let Some(peer) = source.chat.peer.as_ref().map(|peer| peer.id.clone()) else {
            return;
        };

        let (append, debounce, before) = match request {
            SearchRequest::Keyword(value) => {
                panel.query = value;
                panel.history_rows.clear();
                panel.history_searched = false;
                panel.history_has_next = false;
                self.next.borrow_mut().take();
                (false, true, None)
            }
            SearchRequest::Retry => {
                if !panel.history.retryable() {
                    return;
                }
                panel.history_rows.clear();
                panel.history_searched = false;
                panel.history_has_next = false;
                self.next.borrow_mut().take();
                (false, false, None)
            }
            SearchRequest::More => {
                if panel.history.phase != vm::ReadPhase::Ready || !panel.history_has_next {
                    return;
                }
                let before = self.next.borrow().clone();
                if before.is_none() {
                    return;
                }
                (true, false, before)
            }
        };
        let keyword = panel.query.trim().to_owned();
        panel.notice = None;
        let revision = self.advance();
        if keyword.is_empty() {
            panel.history = snapshot(vm::ReadPhase::Ready);
            panel.history_searched = false;
            self.data.set(panel);
            return;
        }
        if keyword.len() > 8192 {
            panel.history = snapshot(vm::ReadPhase::Failed);
            panel.notice = Some("关键词过长，请缩短后重试。".into());
            self.data.set(panel);
            return;
        }
        panel.history = pane::Snapshot {
            phase: vm::ReadPhase::Loading,
            has_snapshot: append,
        };
        self.data.set(panel);

        // A status transition removes the Retry/More button that initiated
        // the request. Run the read under the stable conversation mount, not
        // that transient listener owner; closing the panel or changing scope
        // still invalidates it via the revision and current-mount checks.
        let owner = self.owner;
        let caller = self.clone();
        owner.run(move || {
            spawn(async move {
                // A short UI-only debounce bounds repeated reads while typing.
                // No background retry or write is performed.
                if debounce {
                    timer(Duration::from_millis(260)).await;
                }
                if !visible()
                    || !caller.current_request(&state.get_untracked(), &mount, revision, &keyword)
                {
                    return;
                }
                let (reply, response) = tokio::sync::oneshot::channel();
                send_action(
                    state,
                    &commands,
                    Action::Search(
                        search::Query {
                            target: search::Target::Peer(peer),
                            text: keyword.clone(),
                            before,
                            limit: 50,
                        },
                        reply,
                    ),
                );
                let result = response.await.unwrap_or_else(|_| Err("读取未完成".into()));
                let active = state.get_untracked();
                if !visible() || !caller.current_request(&active, &mount, revision, &keyword) {
                    return;
                }
                caller.apply_reply(&active, &mount, append, result);
            });
        });
    }

    fn apply_reply(
        &self,
        state: &IdentityViewState,
        mount: &Mount,
        append: bool,
        result: Result<search::Page, String>,
    ) {
        let mut panel = self.data.get_untracked();
        let page = match result.and_then(|page| checked_page(state, mount, &panel, append, page)) {
            Ok(page) => page,
            Err(error) => {
                panel.history = pane::Snapshot {
                    phase: vm::ReadPhase::Failed,
                    has_snapshot: append && panel.history_searched,
                };
                panel.history_has_next = false;
                panel.notice = Some(read_error(&error).into());
                self.next.borrow_mut().take();
                self.data.set(panel);
                return;
            }
        };
        panel.history_rows = page.rows;
        panel.history = snapshot(vm::ReadPhase::Ready);
        panel.history_searched = true;
        panel.history_has_next = page.next.is_some();
        panel.notice = None;
        *self.next.borrow_mut() = page.next;
        self.data.set(panel);
    }

    pub(super) fn locate(&self, source: &IdentityViewState, mount: &Mount, id: &vm::MessageId) {
        let panel = self.data.get_untracked();
        if Mount::current(source).as_ref() != Some(mount)
            || panel.kind != Some(pane::PanelKind::History)
            || panel.history.phase != vm::ReadPhase::Ready
            || !panel
                .history_rows
                .iter()
                .any(|hit| &hit.message_id == id && hit.can_locate)
        {
            return;
        }
        let vm::MessageId::Stable(id) = id else {
            return;
        };
        let Some(at) = source
            .chat
            .messages
            .iter()
            .position(|row| row.id.as_str() == id)
            .and_then(|index| u32::try_from(index).ok())
            .filter(|_| self.history_ref.node().is_some())
        else {
            self.data.update(|panel| {
                panel.notice = Some("该条记录不在当前显示范围内，暂不能定位。".into());
            });
            return;
        };
        self.open(None);
        // The live thread keeps this same virtual list mounted across closing
        // the panel. Only the verified current stable message ID yields index.
        self.history_ref
            .scroll_to_index(at, percentage(50.), px(0.), false);
    }
}

pub(super) enum SearchRequest {
    Keyword(String),
    Retry,
    More,
}

struct MappedPage {
    rows: Vec<pane::HistoryRow>,
    next: Option<search::Cursor>,
}

fn checked_page(
    state: &IdentityViewState,
    mount: &Mount,
    panel: &pane::PanelData,
    append: bool,
    page: search::Page,
) -> Result<MappedPage, String> {
    if Mount::current(state).as_ref() != Some(mount)
        || mount.conversation.as_deref() != Some(page.conversation.as_str())
        || !panel.valid_for(&mount.scope(), page.conversation.as_str())
    {
        return Err("会话不可用".into());
    }
    let peer = state.chat.peer.as_ref().ok_or("成员不可用")?;
    let mut rows = if append {
        panel.history_rows.clone()
    } else {
        Vec::new()
    };
    for hit in page.hits {
        if hit.row.id.as_str().starts_with("local:") {
            return Err("会话结果未核实".into());
        }
        let sender = if hit.sender == mount.member && hit.row.mine {
            vm::Person {
                id: mount.member.clone(),
                name: state
                    .directory
                    .members
                    .iter()
                    .find(|member| member.id == mount.member)
                    .map_or_else(|| "当前账号".into(), |member| member.name.clone()),
                picture: None,
            }
        } else if hit.sender == peer.id && !hit.row.mine {
            vm::Person {
                id: peer.id.clone(),
                name: peer.name.clone(),
                picture: None,
            }
        } else {
            return Err("成员不可用".into());
        };
        let stable = vm::MessageId::Stable(hit.row.id.as_str().to_owned());
        if rows.iter().any(|row| row.message_id == stable) {
            return Err("会话结果未核实".into());
        }
        rows.push(pane::HistoryRow {
            message_id: stable,
            sender,
            time_label: String::new(),
            time_at: Some(hit.row.at),
            can_locate: state.chat.messages.iter().any(|row| row.id == hit.row.id),
            body: hit.row.text,
            file_name: None, // no file index was requested
        });
    }
    Ok(MappedPage {
        rows,
        next: page.next,
    })
}

fn read_error(error: &str) -> &'static str {
    match error {
        "成员不可用" | "会话不可用" => "当前成员或会话不可用，读取权限未确认。",
        "当前用户无权访问此工作区"
        | "当前令牌未切换至此工作区；请先显式切换工作区"
        | "数据库拒绝认证或查询；未读取成员" => {
            "当前工作区读取权限未确认，请重新选择工作区。"
        }
        "登录已过期" | "登录会话已过期，请重新登录" => {
            "登录已过期，请重新登录后搜索。"
        }
        "网络请求失败或超时，请重试" => "网络读取失败，请连接网络后重试。",
        "暂未开通" => "本机聊天记录暂不可用，请重新选择工作区后重试。",
        "无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。" => {
            "无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。"
        }
        "读取未完成" => "读取未完成，请重试。",
        "请检查搜索词和每页条数" => "关键词不可用，请检查后重试。",
        _ => "无法核实本机聊天记录，请重试。",
    }
}

#[cfg(test)]
mod tests {
    use super::super::{fixture, project};
    use super::*;

    #[test]
    fn current_direct_details_use_verified_members_without_fake_metadata() {
        let source = fixture();
        let mount = Mount::current(&source).unwrap();
        let messages = project(&source, &mount);
        let panel = initial(&mount, &messages);
        assert_eq!(panel.scope, messages.scope);
        assert_eq!(panel.member_count, Some(2));
        assert_eq!(panel.members.len(), 2);
        assert!(panel.members.iter().all(|member| member.job.is_none()));
        assert!(!panel.can_open_member);
        assert!(panel.can_open_connection_settings);
        assert_eq!(panel.files.phase, vm::ReadPhase::Unavailable);
        assert!(!panel.files.has_snapshot);
        assert!(panel.file_rows.is_empty());
    }

    #[test]
    fn panel_kind_does_not_change_member_or_file_facts() {
        let source = fixture();
        let mount = Mount::current(&source).unwrap();
        let messages = project(&source, &mount);
        let mut panel = initial(&mount, &messages);
        clear_open_state(&mut panel, Some(pane::PanelKind::Files));
        assert_eq!(panel.status_text(), Some("会话文件汇总暂未开通。"));
        assert_eq!(panel.member_count, Some(2));
        assert!(!panel.files.has_snapshot);
        clear_open_state(&mut panel, None);
        assert!(panel.kind.is_none());
        assert_eq!(panel.member_count, Some(2));
    }

    #[test]
    fn archive_hits_keep_authoritative_order_and_window_external_messages() {
        use crate::collaboration::history::search::Hit;
        let source = fixture();
        let mount = Mount::current(&source).unwrap();
        let messages = project(&source, &mount);
        let panel = initial(&mount, &messages);
        let direct = source.chat.direct.as_ref().unwrap();
        let newer = source.chat.messages[0].clone();
        let outside = crate::first_screen::Message {
            id: direct.message_id(false, 99),
            mine: false,
            text: "合成档案中的旧记录".into(),
            delivery: crate::first_screen::Delivery::Sent,
            at: std::time::UNIX_EPOCH,
        };
        let make_page = || search::Page {
            conversation: direct.conversation.clone(),
            hits: vec![
                Hit {
                    sender: direct.peer.clone(),
                    row: newer.clone(),
                },
                Hit {
                    sender: direct.peer.clone(),
                    row: outside.clone(),
                },
            ],
            next: None,
        };
        let mapped = checked_page(&source, &mount, &panel, false, make_page()).unwrap();
        assert_eq!(mapped.rows.len(), 2);
        assert_eq!(
            mapped.rows[0].message_id,
            vm::MessageId::Stable(newer.id.as_str().into())
        );
        assert!(mapped.rows[0].can_locate);
        assert_eq!(mapped.rows[1].body, outside.text);
        assert!(!mapped.rows[1].can_locate);
        assert!(mapped.rows.iter().all(|hit| hit.file_name.is_none()));
        let mut earlier = panel.clone();
        earlier.history_rows.push(mapped.rows[0].clone());
        let second = checked_page(
            &source,
            &mount,
            &earlier,
            true,
            search::Page {
                conversation: direct.conversation.clone(),
                hits: vec![Hit {
                    sender: direct.peer.clone(),
                    row: outside.clone(),
                }],
                next: None,
            },
        )
        .unwrap();
        assert_eq!(second.rows, mapped.rows);
        assert!(checked_page(&source, &mount, &earlier, true, make_page()).is_err());

        let mut stale = source.clone();
        stale.epoch += 1;
        assert!(checked_page(&stale, &mount, &panel, false, make_page()).is_err());
        let mut wrong_sender = make_page();
        wrong_sender.hits[0].sender = "unrelated-example-member".into();
        assert!(checked_page(&source, &mount, &panel, false, wrong_sender).is_err());
        let empty = checked_page(
            &source,
            &mount,
            &panel,
            false,
            search::Page {
                conversation: direct.conversation.clone(),
                hits: vec![],
                next: None,
            },
        )
        .unwrap();
        assert!(empty.rows.is_empty());
    }

    #[test]
    fn search_error_categories_do_not_claim_empty_matches() {
        assert_eq!(
            read_error("成员不可用"),
            "当前成员或会话不可用，读取权限未确认。"
        );
        assert_eq!(read_error("读取未完成"), "读取未完成，请重试。");
        assert!(
            read_error("无法读取聊天记录，请解锁系统密钥库并重新搜索。原记录已保留。")
                .contains("原记录已保留")
        );
        assert_ne!(read_error("登录已过期"), "未找到匹配的本机聊天记录。");
    }
}
