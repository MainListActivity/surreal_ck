//! Two isolated, local-only roles. No identity, peer, RPC or archive is created.
use super::state::{Scope, View};
use super::{card, state::*};
use nsh_core::prelude::*;
use std::rc::Rc;

fn outgoing(state: State, version: &str, until: Option<u64>, prior: bool) -> View {
    View::Outgoing {
        member: "guest".into(),
        current_creator_seat: true,
        generation: Generation(version.into()),
        state,
        until,
        previously_rejected: prior,
    }
}
fn through_adapter(scope: &Scope, label: &str, input: Snapshot) -> Snapshot {
    use super::adapter::{self, InvitationControls};
    use surreal_ck_native_identity::group_control::{self as gc, reinvite as wire};
    let mut controls = InvitationControls {
        capability: input.capability,
        access: input.access,
        workspace: scope.workspace.clone(),
        actor: scope.actor.clone(),
        session: scope.session,
        read: 1,
        server_now: 300,
        incoming: Default::default(),
        outgoing: Default::default(),
        uncertain: Default::default(),
        joined: Default::default(),
    };
    let group = gc::Group {
        id: scope.room.clone(),
        name: label.into(),
        creator: scope.creator.clone(),
        roster: scope.roster.iter().map(|(id, _)| id.clone()).collect(),
    };
    match &input.view {
        View::Outgoing {
            member,
            generation,
            state,
            until,
            previously_rejected,
            ..
        } => {
            let state = match state {
                State::Pending => gc::State::Pending,
                State::Declined => gc::State::Rejected,
                State::Withdrawn => gc::State::Revoked,
                State::Expired => gc::State::Expired,
                State::Unavailable => gc::State::Unavailable,
                State::Accepted => gc::State::Accepted,
            };
            controls.outgoing.insert(
                group.id.clone(),
                wire::ViewV2 {
                    group,
                    revision: 1,
                    own_state: gc::State::Accepted,
                    joined: vec![gc::Seat {
                        member: scope.actor.clone(),
                        epoch: "a".repeat(64),
                        lease_expires_unix: 360,
                    }],
                    outgoing: Some(vec![wire::OutgoingV2 {
                        member: member.clone(),
                        state,
                        invite_generation: generation.0.clone(),
                        invite_expires_unix: *until,
                        previously_rejected: *previously_rejected,
                    }]),
                },
            );
        }
        View::Incoming {
            generation, until, ..
        } => {
            controls.incoming.insert(
                group.id.clone(),
                wire::InviteV2 {
                    group,
                    expires_unix: *until,
                    invite_generation: generation.0.clone(),
                },
            );
        }
        View::OwnJoinedSeat { .. } => {
            controls.joined.insert(group.id.clone());
        }
        View::NoInvitation | View::Unknown => {}
    }
    let projected = adapter::project(scope, &controls);
    // Exact existing rendered state for every positive fixture; negative capability
    // remains an independent gate regardless of whether a row is present.
    assert_eq!(projected, input);
    projected
}
pub(crate) fn preview() -> impl IntoElement {
    let args = std::env::args().collect::<Vec<_>>();
    assert!(args.iter().any(|arg| arg == "--group-reinvite-fixture"));
    let en = args.iter().any(|arg| arg == "--en");
    let recipient = args.iter().any(|arg| arg == "--recipient");
    let names = if en {
        ["Ari", "Robin", "Kai"]
    } else {
        ["阿禾", "小岚", "小川"]
    };
    let room = if en {
        "Saturday reading club"
    } else {
        "周六读书会"
    };
    let scope = Scope {
        workspace: "synthetic-workspace".into(),
        room: "0".repeat(64),
        actor: if recipient { "guest" } else { "owner" }.into(),
        session: 1,
        creator: "owner".into(),
        target: "guest".into(),
        roster: ["owner", "guest", "peer"]
            .into_iter()
            .zip(names)
            .map(|(id, n)| (id.to_owned(), n.to_owned()))
            .collect(),
    };
    let mode = args
        .iter()
        .find_map(|s| s.strip_prefix("--case="))
        .unwrap_or("normal");
    let outcome = match mode {
        "rate" => ResultKind::RateLimited,
        "uncertain" => ResultKind::Uncertain,
        "conflict" => ResultKind::Conflict,
        "failed" => ResultKind::Unavailable,
        "denied" => ResultKind::Denied,
        _ => ResultKind::Recorded,
    };
    let cap = Capability::from_probe(match mode {
        "legacy" => Probe::ConfirmedAbsent,
        "unknown" => Probe::Failed,
        _ => Probe::Value("group_control_reinvite_v1"),
    });
    let access = if mode == "readonly" {
        Access::ReadOnly
    } else {
        Access::Writable
    };
    let initial = Snapshot {
        capability: cap,
        access,
        view: match mode {
            "expired" => outgoing(
                State::Expired,
                "1111111111111111111111111111111111111111111111111111111111111111",
                Some(250),
                false,
            ),
            "withdrawn" => outgoing(
                State::Withdrawn,
                "1111111111111111111111111111111111111111111111111111111111111111",
                Some(250),
                false,
            ),
            "cooldown" => outgoing(State::Declined, "", Some(420), true),
            "unavailable" | "rate" | "uncertain" | "conflict" | "failed" | "denied" => {
                outgoing(State::Unavailable, "", None, false)
            }
            "accepted" => outgoing(State::Accepted, "", None, false),
            _ if recipient => View::Incoming {
                recipient: "guest".into(),
                generation: Generation(
                    "2222222222222222222222222222222222222222222222222222222222222222".into(),
                ),
                until: 420,
            },
            _ => outgoing(State::Declined, "", Some(250), true),
        },
    };
    let initial = through_adapter(&scope, room, initial);
    let chosen = signal(None::<Action>);
    let upstream = signal(initial.clone());
    let mut model = Panel::new(scope);
    let read = model.begin_read();
    assert!(model.apply(&read, initial));
    let panel = signal(model);
    let now = signal(300_u64);
    effect(move || eprintln!("reinvite-fixture:lifecycle={}", lifecycle().name()));
    effect(move || eprintln!("reinvite-fixture:view={:?}", panel.get().notice(now.get())));
    let sink = Rc::new(move |intent: Intent| {
        assert_eq!(intent.scope.room, "0".repeat(64));
        assert_eq!(intent.scope.target, "guest");
        let old = upstream.get_untracked();
        let (expected, ack) = match &old.view {
            View::Outgoing {
                generation,
                previously_rejected,
                state,
                ..
            } if !recipient => (
                generation,
                intent.action == Action::Invite
                    && (*previously_rejected || *state == State::Declined),
            ),
            View::Incoming { generation, .. } if recipient => (generation, false),
            _ => panic!("unexpected actor for simulated snapshot"),
        };
        assert_eq!(expected, &intent.expected);
        assert_eq!(intent.acknowledge_rejection, ack);
        if outcome == ResultKind::Recorded {
            let next = match intent.action {
                Action::Invite => outgoing(
                    State::Pending,
                    "3333333333333333333333333333333333333333333333333333333333333333",
                    Some(420),
                    ack,
                ),
                Action::Withdraw => outgoing(
                    State::Withdrawn,
                    &intent.expected.0,
                    Some(420),
                    matches!(
                        &old.view,
                        View::Outgoing {
                            previously_rejected: true,
                            ..
                        }
                    ),
                ),
                Action::Join => View::OwnJoinedSeat {
                    member: "guest".into(),
                },
                Action::Decline => View::NoInvitation,
            };
            upstream.set(through_adapter(
                &intent.scope,
                room,
                Snapshot { view: next, ..old },
            ));
        }
        chosen.set(Some(intent.action));
        eprintln!("reinvite-fixture:explicit-action:{:?}", intent.action);
        let mut model = panel.get_untracked();
        assert!(model.finish(&intent, outcome));
        panel.set(model);
    });
    let refresh = move || {
        let mut model = panel.get_untracked();
        let r = model.begin_read();
        assert!(model.apply(&r, upstream.get_untracked()));
        panel.set(model);
        eprintln!("reinvite-fixture:read:{:?}", chosen.get_untracked());
    };
    let title = if recipient {
        if en {
            "Invitation to this group"
        } else {
            "这个群的邀请"
        }
    } else if en {
        "Invite a member again"
    } else {
        "再次邀请群成员"
    };
    let roster = if en {
        format!("Original members: {}", names.join(", "))
    } else {
        format!("原群成员：{}", names.join("、"))
    };
    view().flex_1().min_h(px(0.))
        .child(view().h(px(26.)).flex_shrink_0().bg(rgb(0xffe7a2)).items_center().justify_center()
            .child(text(if en{"Synthetic preview · No network"}else{"合成预览 · 不连接网络"}).text_size(px(13.))))
        .child(crate::low_window_probe!("reinvite-scroll",scroll()).flex_1().min_h(px(0.)).keyboard_taps(KeyboardTaps::Handled)
            .child(view().p_4().gap_3().min_w(px(0.))
                .child(text(title).text_size(px(22.)).font_weight(FontWeight::SEMIBOLD))
                .child(text(room).text_size(px(18.)))
                .child(crate::ui::note(move||roster.clone()))
                .child(card::card(panel,now,en,sink,refresh,||false))
                .child(crate::ui::note(move||if en{"Only original members can be invited. Members who have joined can keep chatting."}else{"只能再次邀请原名单中的成员。已加入的成员可以继续聊天。"}.into()))))
}
