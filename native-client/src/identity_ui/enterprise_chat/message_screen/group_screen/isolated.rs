//! Strict synthetic presentation fixture. The real adapter, NSH controls and
//! scoped commands are used; the receiver below records local test intents.
//! It starts no actual identity session, server, file transfer or transport.
use super::*;
use std::collections::BTreeSet;
use v2::{Availability, MemberStatus, MemberStatusView, RoomView, Snapshot};

fn group(id: char, name: &str, creator: &str, roster: &[&str]) -> gc::Group {
    gc::Group {
        id: id.to_string().repeat(64),
        name: name.into(),
        creator: creator.into(),
        roster: roster.iter().map(|s| s.to_string()).collect(),
    }
}
fn cid(group: &gc::Group) -> ConversationId {
    Direct::group_v2("ws_fixture", "user:a", &group.id)
        .unwrap()
        .conversation
}
fn room(group: gc::Group, statuses: &[MemberStatus]) -> RoomView {
    let members = group
        .roster
        .iter()
        .zip(statuses)
        .map(|(id, status)| MemberStatusView {
            member: id.clone(),
            status: *status,
            revoke: *status == MemberStatus::PendingUnknown,
            retry: *status == MemberStatus::Failed,
            wait_retry: false,
        })
        .collect();
    RoomView {
        meta: group,
        members,
        messages: vec![],
        activity: Some(Activity::default()),
        ready: statuses.contains(&MemberStatus::Connected),
        pending_count: 0,
        joined: true,
        waiting_authority: false,
        rejoin: false,
    }
}
pub(in crate::identity_ui) fn fixture() -> impl IntoElement {
    let args = std::env::args().collect::<Vec<_>>();
    assert!(args.iter().any(|a| a == "--group-control-fixture"));
    let from_host = args.iter().any(|a| a == "--language-from-host");
    let english = if from_host {
        crate::lang::english()
    } else {
        args.iter().any(|a| a == "--en")
    };
    let closed = args.iter().any(|a| a == "--closed");
    let availability = if args.iter().any(|a| a == "--old") {
        Availability::Unsupported
    } else if args.iter().any(|a| a == "--failed") {
        Availability::Failed
    } else {
        Availability::Supported
    };
    let mut identity = IdentityViewState::new(true);
    identity.signed_in = true;
    identity.phase = Phase::Ready;
    identity.epoch = 42;
    identity.directory.can_chat = true;
    identity.directory.selected_slug = Some("fixture".into());
    identity.directory.chat_members = ["a", "b", "c", "d", "e", "f", "g"]
        .into_iter()
        .enumerate()
        .map(|(i, id)| MemberChoice {
            id: format!("user:{id}"),
            name: if english {
                ["Alex", "Blue", "Casey", "Devon", "Eli", "Fran", "Gale"][i]
            } else {
                ["小明", "小蓝", "小岑", "小杜", "小艾", "小方", "小高"][i]
            }
            .into(),
            pending: false,
        })
        .collect();
    let identity = signal(identity);
    let existing = group(
        'a',
        if english {
            "Existing group — a very long name for layout"
        } else {
            "现有群聊 · 很长很长的群聊名称适配"
        },
        "a",
        &["a", "b", "c", "d", "e", "f", "g"],
    );
    let invite = group(
        'b',
        if english {
            "A group invitation"
        } else {
            "收到的群邀请"
        },
        "b",
        &["a", "b", "c"],
    );
    let existing_id = cid(&existing);
    let initial = Snapshot {
        availability,
        local: "user:a".into(),
        history: v2::LocalHistory::Ready,
        page_count: 1,
        online: if availability == Availability::Supported {
            BTreeMap::from([
                ("a".into(), true),
                ("b".into(), true),
                ("c".into(), true),
                ("d".into(), false),
                ("e".into(), false),
                ("f".into(), false),
                ("g".into(), false),
            ])
        } else {
            BTreeMap::new()
        },
        invites: if availability == Availability::Supported {
            vec![gc::Invite {
                group: invite.clone(),
                expires_unix: 300,
            }]
        } else {
            vec![]
        },
        rooms: if availability == Availability::Supported {
            BTreeMap::from([(
                existing_id.clone(),
                room(
                    existing.clone(),
                    &[
                        MemberStatus::SelfJoined,
                        MemberStatus::Connected,
                        MemberStatus::PendingUnknown,
                        MemberStatus::Rejected,
                        MemberStatus::Expired,
                        MemberStatus::Failed,
                        MemberStatus::Offline,
                    ],
                ),
            )])
        } else {
            BTreeMap::new()
        },
        ..Snapshot::default()
    };
    let (commands, rx) = async_channel::unbounded();
    let controller = Controller::new(identity, commands);
    controller.scope(42, 1, true);
    controller.update(42, 1, initial.clone());
    if !from_host {
        controller.english.set(english);
    }
    controller.open();
    if closed {
        controller.update(42, 1, Snapshot::default());
        controller.setup.set(true);
    }
    effect(move || eprintln!("group-fixture:lifecycle={}", lifecycle().name()));
    spawn(async move {
        let mut state = if closed {
            closed_snapshot(initial)
        } else {
            initial
        };
        let mut created = false;
        let mut joined = false;
        let mut sent = false;
        let mut revoked = false;
        let mut retried = false;
        let mut preferences = 0u8;
        let new = group('c', "Fixture group", "a", &["a", "b", "c"]);
        let new_id = cid(&new);
        let join_id = cid(&invite);
        while let Ok(command) = rx.recv().await {
            let Command::Group(42, 1, request) = command else {
                panic!("incorrect fixture scope")
            };
            let response = match request {
                v2::Request::Create { name, members } => {
                    assert!(availability == Availability::Supported);
                    assert!(!created);
                    assert_eq!(name, "Fixture group");
                    assert_eq!(members, vec!["b".to_owned(), "c".to_owned()]);
                    created = true;
                    eprintln!("group-fixture:create:exact-name-two-online-members-once");
                    state.rooms.insert(
                        new_id.clone(),
                        room(
                            new.clone(),
                            &[
                                MemberStatus::SelfJoined,
                                MemberStatus::Connected,
                                MemberStatus::Offline,
                            ],
                        ),
                    );
                    v2::Response::Joined(new_id.clone())
                }
                v2::Request::Join(id) => {
                    assert_eq!(id, invite.id);
                    assert!(!joined);
                    joined = true;
                    eprintln!("group-fixture:join:exact-invitation-once");
                    state.invites.clear();
                    state.rooms.insert(
                        join_id.clone(),
                        room(
                            invite.clone(),
                            &[
                                MemberStatus::SelfJoined,
                                MemberStatus::Connected,
                                MemberStatus::Connecting,
                            ],
                        ),
                    );
                    v2::Response::Joined(join_id.clone())
                }
                v2::Request::Send(id, text) => {
                    assert_eq!(id, new_id);
                    assert_eq!(text, "Fixture message");
                    assert!(!sent);
                    sent = true;
                    eprintln!("group-fixture:send:exact-draft-once");
                    let nonce = "1".repeat(64);
                    let rowid = Direct::group_v2("ws_fixture", "user:a", &new.id)
                        .unwrap()
                        .group_message("user:a", &nonce);
                    let row = Message {
                        id: rowid,
                        mine: true,
                        text,
                        delivery: Delivery::Sent,
                        at: std::time::SystemTime::now(),
                    };
                    state
                        .rooms
                        .get_mut(&id)
                        .unwrap()
                        .messages
                        .push(v2::MessageView {
                            sender: "a".into(),
                            row,
                            targets: BTreeSet::from(["b".into()]),
                            confirmed: BTreeSet::from(["b".into()]),
                        });
                    v2::Response::Queued
                }
                v2::Request::Revoke(id, member) => {
                    assert_eq!(id, existing_id);
                    assert_eq!(member, "c");
                    assert!(!revoked);
                    revoked = true;
                    eprintln!("group-fixture:revoke:exact-pending-member");
                    let member = state
                        .rooms
                        .get_mut(&id)
                        .unwrap()
                        .members
                        .iter_mut()
                        .find(|m| m.member == "c")
                        .unwrap();
                    member.revoke = false;
                    member.status = MemberStatus::Revoked;
                    v2::Response::Accepted
                }
                v2::Request::RetryLink(id, member) => {
                    assert_eq!(id, existing_id);
                    assert_eq!(member, "f");
                    assert!(!retried);
                    retried = true;
                    eprintln!("group-fixture:retry:exact-failed-member");
                    let member = state
                        .rooms
                        .get_mut(&id)
                        .unwrap()
                        .members
                        .iter_mut()
                        .find(|m| m.member == "f")
                        .unwrap();
                    member.retry = false;
                    member.status = MemberStatus::Connecting;
                    v2::Response::Accepted
                }
                v2::Request::Change(id, change) => {
                    assert_eq!(id, new_id);
                    let expected = match preferences {
                        0 => Change::Pin(true),
                        1 => Change::Mute(true),
                        2 => Change::Pin(false),
                        3 => Change::Mute(false),
                        _ => panic!("duplicate fixture preference"),
                    };
                    assert_eq!(change, expected);
                    let activity = state.rooms.get_mut(&id).unwrap().activity.as_mut().unwrap();
                    match change {
                        Change::Pin(value) => {
                            activity.pinned = value;
                            eprintln!("group-fixture:pin:{value}:exact-created-group");
                        }
                        Change::Mute(value) => {
                            activity.muted = value;
                            eprintln!("group-fixture:mute:{value}:exact-created-group");
                        }
                        Change::ReadThrough(_) => panic!("Fixture must never fake a visible read"),
                    }
                    preferences += 1;
                    let old = state
                        .rooms
                        .get(&existing_id)
                        .unwrap()
                        .activity
                        .as_ref()
                        .unwrap();
                    assert!(!old.pinned && !old.muted);
                    v2::Response::Accepted
                }
                v2::Request::Refresh => {
                    eprintln!("group-fixture:refresh:capability-preserved");
                    if closed {
                        controller.update(42, 1, state.clone());
                        controller.reply(
                            42,
                            1,
                            Err("群聊后台未能恢复，请重新选择工作区或重新登录。".into()),
                        );
                        continue;
                    }
                    v2::Response::Accepted
                }
                _ => panic!("unexpected synthetic group intent"),
            };
            controller.update(42, 1, state.clone());
            controller.reply(42, 1, Ok(response));
            if let Some(activity) = state
                .rooms
                .get(&new_id)
                .and_then(|room| room.activity.as_ref())
            {
                eprintln!(
                    "group-fixture:preference-readback:{}:{}:steps={preferences}",
                    activity.pinned, activity.muted
                );
            }
        }
    });
    view()
        .flex_1()
        .min_h(px(0.))
        .child(
            view()
                .h(px(22.))
                .bg(rgb(0xffe7a2))
                .items_center()
                .justify_center()
                .child(text("Synthetic UI · 隔离群聊界面 · No network").text_size(px(12.))),
        )
        .child(controller.screen(|| true, || true, |_| {}, signal(false)))
}
