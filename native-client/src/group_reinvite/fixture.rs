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
        room: "synthetic-room".into(),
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
            "expired" => outgoing(State::Expired, "synthetic-previous", Some(250), false),
            "withdrawn" => outgoing(State::Withdrawn, "synthetic-previous", Some(250), false),
            "cooldown" => outgoing(State::Declined, "", Some(420), true),
            "unavailable" | "rate" | "uncertain" | "conflict" | "failed" | "denied" => {
                outgoing(State::Unavailable, "", None, false)
            }
            "accepted" => outgoing(State::Accepted, "", None, false),
            _ if recipient => View::Incoming {
                recipient: "guest".into(),
                generation: Generation("synthetic-current".into()),
                until: 420,
            },
            _ => outgoing(State::Declined, "", Some(250), true),
        },
    };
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
        assert_eq!(intent.scope.room, "synthetic-room");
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
                Action::Invite => outgoing(State::Pending, "synthetic-next", Some(420), ack),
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
            upstream.set(Snapshot { view: next, ..old });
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
                .child(card::card(panel,now,en,sink,refresh))
                .child(crate::ui::note(move||if en{"Only original members can be invited. Members who have joined can keep chatting."}else{"只能再次邀请原名单中的成员。已加入的成员可以继续聊天。"}.into()))))
}
