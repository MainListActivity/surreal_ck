//! An isolated native layout-only fixture. Same live message/rail/composer,
//! account overlay and file-transfer panel; all identities/messages are fixed
//! synthetic data, with no transport, login, file picker or real storage.
use super::*;
use crate::collaboration_message::{self as message_ui, model as vm};
use std::rc::Rc;

const DIRECT: &str = "synthetic-direct";
const GROUP: &str = "synthetic-group";
const INPUT: &str = "layout-check";
const RESIZE_INPUT: &str = "layout-checkZ";
const DIRECT_NAME: &str = "很长的私聊会话名称 · Long private conversation name and absolutely no real user information · 需要省略的末尾 · 额外的合成中文长名称测试 · Another intentionally long synthetic suffix to verify ellipsis at all window sizes";
const GROUP_NAME: &str = "在线群聊 · 中文超长群组成员名称及项目描述 · A very long English group title with a deliberately clipped ending · 需要省略的末尾 · 额外的合成中文长名称测试 · Another intentionally long synthetic suffix to verify ellipsis at all window sizes";

fn person(id: &str, name: &str) -> vm::Person {
    vm::Person {
        id: id.into(),
        name: name.into(),
        picture: None,
    }
}
fn conversation(group: bool, local: &vm::Person) -> vm::Conversation {
    let peer = person("synthetic-peer", "合成同事");
    let mut members = vec![local.clone(), peer.clone()];
    if group {
        members.push(person("synthetic-third", "另一位合成同事"));
    }
    vm::Conversation {
        id: if group { GROUP } else { DIRECT }.into(),
        title: if group { GROUP_NAME } else { DIRECT_NAME }.into(),
        picture: None,
        kind: if group {
            vm::ConversationKind::Group
        } else {
            vm::ConversationKind::Direct
        },
        member_count: Some(members.len()),
        members,
        summary: "这是一条合成消息。".into(),
        time_label: "09:00".into(),
        time_at: None,
        unread: Some(0),
        pinned: Some(true),
        muted: Some(false),
        activity_writable: false,
        text_only: group,
        draft_writable: true,
        latest_received: None,
        connection_note: group.then(|| "合成布局：所有成员已连接。".into()),
        announcement: None,
        messages: vec![vm::Message {
            id: vm::MessageId::Stable(
                if group {
                    "synthetic-group-row"
                } else {
                    "synthetic-direct-row"
                }
                .into(),
            ),
            sender: peer,
            sequence: None,
            time_label: "09:00".into(),
            time_at: None,
            day_label: "今天".into(),
            body: "合成记录 · 仅供布局与输入验证。".into(),
            attachment: None,
            delivery: vm::Delivery::Received,
            reactions: None,
        }],
        thread_phase: vm::ReadPhase::Ready,
        draft: String::new(),
        can_compose: true,
    }
}

pub(in crate::identity_ui) fn fixture() -> impl IntoElement {
    fixture_with_files(true, |group| {
        // The original Build 6 comparison uses the original isolated panel.
        let (file_commands, file_in) = async_channel::unbounded();
        let _file_in = stored(file_in);
        when(
            move || !group,
            move || crate::file_ui::Files::new().panel(file_commands.clone(), signal(false)),
        )
    })
}

pub(super) fn fixture_with_files<E: IntoElement>(
    show_marker: bool,
    file_surface: impl FnOnce(bool) -> E,
) -> impl IntoElement {
    assert!(std::env::args().any(|arg| arg == "--low-window-fixture"));
    let original = std::env::args().any(|arg| arg == "--baseline");
    let compact_strip = move || {
        !original
            && window().width.0 >= window().height.0
            && (window().width.0 < 360. || window().height.0 < 260.)
    };
    let group = std::env::args().any(|arg| arg == "--group");
    let account_scene = std::env::args().any(|arg| arg == "--account");
    let list_scene = std::env::args().any(|arg| arg == "--list");
    let account_open = signal(account_scene);
    let local = person("synthetic-local", "合成当前账号");
    let scope = vm::ScreenScope {
        provenance: vm::Provenance::Live,
        account_id: local.id.clone(),
        workspace_id: "synthetic-workspace".into(),
        generation: 1,
    };
    let data = signal(vm::ScreenData {
        scope: scope.clone(),
        account: local.clone(),
        conversations: vec![conversation(false, &local), conversation(true, &local)],
        selected_id: Some(if group { GROUP } else { DIRECT }.into()),
        list_phase: vm::ReadPhase::Ready,
        parallel_mode: group,
        list_status: None,
        query: String::new(),
        filter: vm::Filter::All,
        mobile_thread: !list_scene,
        expanded_composer: false,
        notice: None,
    });
    let dispatch = Rc::new(move |intent: vm::ScopedIntent| {
        assert_eq!(intent.scope, scope);
        match intent.action {
            vm::Intent::BackToList => {
                eprintln!("low-window:nav:消息");
                data.update(|s| s.mobile_thread = false);
            }
            vm::Intent::OpenConversation(id) => data.update(|s| {
                if s.conversations.iter().any(|c| c.id == id) {
                    s.selected_id = Some(id);
                    s.mobile_thread = true;
                }
            }),
            vm::Intent::ChangeDraft { conversation, text } => data.update(|s| {
                if let Some(c) = s.conversations.iter_mut().find(|c| c.id == conversation) {
                    c.draft = text;
                    if c.draft == INPUT {
                        eprintln!("low-window:input:readback-ok");
                    } else if c.draft == RESIZE_INPUT {
                        eprintln!("low-window:input:resize-readback-ok");
                    }
                }
            }),
            vm::Intent::OpenTool(tool) => match tool {
                vm::Tool::Meetings => eprintln!("low-window:nav:会议"),
                vm::Tool::Contacts => eprintln!("low-window:nav:通讯录"),
                vm::Tool::Files => eprintln!("low-window:nav:文件"),
                vm::Tool::Settings => eprintln!("low-window:nav:设置"),
                vm::Tool::Profile => {
                    eprintln!("low-window:nav:个人资料");
                    account_open.set(true);
                }
                _ => {}
            },
            vm::Intent::SelectFilter(filter) => data.update(|s| s.filter = filter),
            vm::Intent::ReadThrough { .. } => {}
            vm::Intent::SubmitDraft { .. } => panic!("This isolated fixture never sends messages"),
            _ => {}
        }
    });
    let chat = message_ui::screen_with_live_panel_slot(
        message_ui::Presentation::new(data, dispatch, |_| None),
        || false,
        view,
    );
    let chat = message_with_file_transfer(chat, file_surface(group));

    let mut account_state = IdentityViewState::new(true);
    account_state.signed_in = true;
    account_state.phase = Phase::Ready;
    account_state.epoch = 7;
    account_state.directory.selected_slug = Some("synthetic-workspace".into());
    account_state.directory.can_chat = true;
    account_state.directory.workspaces.push(WorkspaceChoice {
        pending: false,
        slug: "synthetic-workspace".into(),
        name: "合成工作区".into(),
        role: "成员",
    });
    let account_state = signal(account_state);
    let (commands, input) = async_channel::unbounded();
    let _input = stored(input);
    let account = account_content(
        account_state,
        true,
        (commands.clone(), commands.clone(), commands.clone()),
        signal(None),
        crate::enterprise_file_tools::FileTools::new(),
        #[cfg(feature = "experimental-enterprise-media")]
        crate::enterprise_tools::MediaTools::new(),
    );
    let controls = local_clear::controls(account_state, account_open, commands, || {});
    let overlay = crate::render_account_panel(
        account.child(controls.body).into_element(),
        controls.footer,
        || false,
        account_open,
    );
    effect(move || eprintln!("low-window:account:{}", account_open.get()));
    let root = view()
        .flex_1()
        .min_h(px(0.))
        .bg(move || nsh_base::theme().background);
    let root = if show_marker {
        root.child(
            view()
                .h(px(22.))
                .flex_shrink_0()
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("示例 · 原生布局隔离 · 未连接真实服务").text_size(px(12.))),
        )
    } else {
        root
    };
    root
        // Reserve the same ordinary signed-in workspace strip spacing as
        // the real desktop App, in addition to the separate synthetic marker.
        .child(
            view()
                .flex_row()
                .flex_shrink_0()
                .items_center()
                .gap_3()
                .px_4()
                .py_2()
                .style_when(compact_strip, |style| style.px_1().py(px(0.)).gap_1())
                .child(
                    nsh_base::button()
                        .px_3()
                        .py_2()
                        .style_when(compact_strip, |style| style.px_1().py_1().min_w(px(0.)))
                        .rounded(px(8.))
                        .bg(move || nsh_base::theme().card)
                        .child(text("合成工作区")),
                ),
        )
        .child(chat)
        .child(overlay)
}
