use super::*;

pub(super) fn scope(actor: &str) -> Scope {
    Scope {
        workspace: "studio".into(),
        room: "garden".into(),
        actor: actor.into(),
        session: 1,
        creator: "owner".into(),
        target: "guest".into(),
        roster: ["owner", "guest", "peer"]
            .into_iter()
            .map(|id| (id.into(), id.into()))
            .collect(),
    }
}
fn gen_(s: &str) -> Generation {
    Generation(s.into())
}
fn outgoing(state: State, version: &str, until: Option<u64>, prior: bool) -> View {
    View::Outgoing {
        member: "guest".into(),
        current_creator_seat: true,
        generation: gen_(version),
        state,
        until,
        previously_rejected: prior,
    }
}
fn incoming(version: &str, until: u64) -> View {
    View::Incoming {
        recipient: "guest".into(),
        generation: gen_(version),
        until,
    }
}
fn known(view: View) -> Snapshot {
    Snapshot {
        capability: Capability::Reinvite,
        access: Access::Writable,
        view,
    }
}
fn read(p: &mut Panel, view: View) {
    let t = p.begin_read();
    assert!(p.apply(&t, known(view)));
}
fn panel(actor: &str, view: View) -> Panel {
    let mut p = Panel::new(scope(actor));
    read(&mut p, view);
    p
}
const NOW: u64 = 300;

#[test]
fn exact_scope_and_auth_only_no_private_history_for_others() {
    for actor in ["guest", "peer", "stranger"] {
        let mut p = panel(actor, outgoing(State::Declined, "", Some(200), true));
        assert_eq!(p.notice(NOW), Notice::Unknown);
        assert!(p.choose(Action::Invite, NOW).is_none());
    }
    for mutate in [0, 1, 2, 3] {
        let mut s = scope("owner");
        match mutate {
            0 => s.target = "outsider".into(),
            1 => s.target = "owner".into(),
            2 => s.roster.pop().map(drop).unwrap(),
            _ => s.roster.push(s.roster[1].clone()),
        };
        let mut p = Panel::new(s);
        read(&mut p, outgoing(State::Unavailable, "", None, false));
        assert!(p.actions(NOW).is_empty());
    }
}
#[test]
fn accepted_never_reinvited_no_mutation_to_other_seat_or_roster() {
    let accepted = panel("owner", outgoing(State::Accepted, "", None, true));
    assert_eq!(accepted.notice(NOW), Notice::Accepted);
    assert!(accepted.actions(NOW).is_empty());
    let mut other = panel("owner", outgoing(State::Unavailable, "", None, false));
    let original = other.scope().clone();
    assert!(other.choose(Action::Invite, NOW).is_some());
    assert_eq!(other.scope, original);
    assert_eq!(accepted.notice(NOW), Notice::Accepted);
}
#[test]
fn pending_not_replaced_and_per_member_deadlines() {
    let mut p = panel(
        "owner",
        outgoing(State::Pending, "current", Some(420), false),
    );
    for now in [300, 418, 419] {
        assert_eq!(p.actions(now), [Action::Withdraw]);
        assert!(p.choose(Action::Invite, now).is_none());
    }
    assert_eq!(p.notice(420), Notice::Expired);
    assert_eq!(p.actions(420), [Action::Invite]);
    let i = p.choose(Action::Invite, 420).unwrap();
    assert_eq!(i.expected, gen_("current"));
    assert!(!i.acknowledge_rejection);
    assert!(p.choose(Action::Invite, 420).is_none());
}
#[test]
fn declined_requires_explicit_ack_per_group_member_and_generation_cancel_does_nothing() {
    let mut p = panel("owner", outgoing(State::Declined, "old", Some(350), true));
    assert_eq!(p.notice(NOW), Notice::DeclineWait);
    assert!(p.actions(NOW).is_empty());
    assert!(p.choose(Action::Invite, 351).is_none());
    assert_eq!(p.notice(351), Notice::AskAgain);
    p.cancel();
    assert_eq!(p.notice(351), Notice::Declined);
    assert!(p.confirm(351).is_none());
    p.choose(Action::Invite, 351);
    read(&mut p, outgoing(State::Expired, "new", Some(350), true));
    assert!(p.confirm(351).is_none());
    assert!(p.choose(Action::Invite, 351).is_none());
    let i = p.confirm(351).unwrap();
    assert!(i.acknowledge_rejection);
    assert_eq!(i.expected, gen_("new"));
    assert!(p.confirm(351).is_none());
}
#[test]
fn expiry_and_withdrawal_do_not_imply_decline() {
    for (s, label) in [
        (State::Expired, Notice::Expired),
        (State::Withdrawn, Notice::Withdrawn),
    ] {
        let mut p = panel("owner", outgoing(s, "v", Some(299), false));
        assert_eq!(p.notice(NOW), label);
        let i = p.choose(Action::Invite, NOW).unwrap();
        assert!(!i.acknowledge_rejection);
    }
    let p = panel("owner", outgoing(State::Withdrawn, "x", Some(350), false));
    assert_eq!(p.notice(NOW), Notice::WithdrawWait);
    assert!(p.actions(NOW).is_empty());
}
#[test]
fn unsupported_unknown_read_only_and_missing_deadline_fail_closed() {
    for (cap, access, n) in [
        (Capability::Legacy, Access::Writable, Notice::Legacy),
        (Capability::Unknown, Access::Writable, Notice::Unknown),
        (Capability::Reinvite, Access::Unknown, Notice::Unknown),
        (Capability::Reinvite, Access::ReadOnly, Notice::ReadOnly),
    ] {
        let mut p = Panel::new(scope("owner"));
        let t = p.begin_read();
        assert!(p.apply(
            &t,
            Snapshot {
                capability: cap,
                access,
                view: outgoing(State::Declined, "x", Some(1), true)
            }
        ));
        assert_eq!(p.notice(NOW), n);
        assert!(p.actions(NOW).is_empty());
    }
    let p = panel("owner", outgoing(State::Pending, "", None, false));
    assert_eq!(p.notice(NOW), Notice::Unknown);
}
#[test]
fn only_current_person_can_accept_once_previous_generation_cannot_reappear() {
    let mut p = panel("guest", incoming("first", 420));
    assert_eq!(p.actions(NOW), [Action::Join, Action::Decline]);
    let first = p.begin_read();
    let later = p.begin_read();
    assert!(p.apply(&later, known(incoming("next", 440))));
    assert!(!p.apply(&first, known(incoming("first", 420))));
    assert!(!p.apply(&later, known(incoming("first", 420))));
    let i = p.choose(Action::Join, NOW).unwrap();
    assert_eq!(i.expected, gen_("next"));
    assert!(p.choose(Action::Decline, NOW).is_none());
    assert!(p.choose(Action::Join, NOW).is_none());
    assert!(p.finish(&i, ResultKind::Recorded));
    assert_eq!(p.notice(NOW), Notice::Recorded);
    for actor in ["owner", "peer"] {
        let p = panel(actor, incoming("latest", 420));
        assert_eq!(p.notice(NOW), Notice::Unknown);
    }
    let mut p = panel("guest", incoming("stale", 300));
    assert!(p.choose(Action::Join, NOW).is_none());
    read(&mut p, View::NoInvitation);
    assert_eq!(p.notice(NOW), Notice::Absent);
}
#[test]
fn receipt_is_not_delivery_old_read_duplicate_reply_and_lost_reply_do_not_resend() {
    for result in [ResultKind::Recorded, ResultKind::Uncertain] {
        let original = outgoing(State::Unavailable, "", None, false);
        let mut p = panel("owner", original.clone());
        let stale = p.begin_read();
        let i = p.choose(Action::Invite, NOW).unwrap();
        assert!(!p.apply(&stale, known(original.clone())));
        assert_eq!(p.notice(NOW), Notice::Working);
        assert!(p.finish(&i, result));
        assert!(!p.finish(&i, ResultKind::Denied));
        assert_eq!(
            p.notice(NOW),
            if result == ResultKind::Recorded {
                Notice::Recorded
            } else {
                Notice::Uncertain
            }
        );
        let broken = p.begin_read();
        p.apply(&broken, Snapshot::default());
        assert_eq!(p.notice(NOW), Notice::Unknown);
        read(&mut p, original);
        assert!(p.choose(Action::Invite, NOW).is_none());
        read(&mut p, outgoing(State::Pending, "next", Some(420), false));
        assert_eq!(p.notice(NOW), Notice::Pending);
        assert!(!p.finish(&i, ResultKind::Uncertain));
        assert!(p.choose(Action::Invite, NOW).is_none());
    }
}
#[test]
fn rate_limit_and_definitive_failures_require_fresh_read_and_personal_click() {
    for (result, label) in [
        (ResultKind::RateLimited, Notice::RateLimited),
        (ResultKind::Conflict, Notice::Conflict),
        (ResultKind::Unavailable, Notice::Failed),
        (ResultKind::Denied, Notice::Denied),
    ] {
        let v = outgoing(State::Expired, "old", Some(200), false);
        let mut p = panel("owner", v.clone());
        let i = p.choose(Action::Invite, NOW).unwrap();
        p.finish(&i, result);
        assert_eq!(p.notice(9999), label);
        assert!(p.choose(Action::Invite, 9999).is_none());
        read(&mut p, v);
        let j = p.choose(Action::Invite, 9999).unwrap();
        assert_ne!(j.serial, i.serial);
    }
}
#[test]
fn server_rejection_ack_requires_fresh_history_and_a_new_explicit_confirmation() {
    let version = "prior";
    let mut p = panel("owner", outgoing(State::Unavailable, version, None, false));
    let first_button = p.choices(NOW)[0].clone();
    let first = p.click(&first_button, NOW).unwrap();
    assert!(!first.acknowledge_rejection);
    assert!(p.finish(&first, ResultKind::RejectionAckRequired));
    assert_eq!(p.notice(NOW), Notice::RejectionAckRequired);
    assert!(p.actions(NOW).is_empty());
    assert!(p.click(&first_button, NOW).is_none());
    assert!(p.question().is_none());

    // Only a new authoritative read can reveal rejection history. The
    // previous request is never automatically repeated or upgraded to ack=true.
    read(&mut p, outgoing(State::Declined, version, Some(200), true));
    let button = p.choices(NOW)[0].clone();
    assert!(p.click(&button, NOW).is_none());
    assert_eq!(p.notice(NOW), Notice::AskAgain);
    let prompt = p.question().unwrap();
    assert!(p.answer(&prompt, false, NOW).is_none());
    assert!(p.question().is_none());
    assert!(p.click(&button, NOW).is_none());
    let prompt = p.question().unwrap();
    let agreed = p.answer(&prompt, true, NOW).unwrap();
    assert_eq!(agreed.scope, first.scope);
    assert_eq!(agreed.expected, first.expected);
    assert_ne!(agreed.serial, first.serial);
    assert!(agreed.acknowledge_rejection);
    assert!(p.actions(NOW).is_empty());
    assert!(!p.finish(&first, ResultKind::Recorded));
}

#[test]
fn cross_account_workspace_and_session_completions_never_apply() {
    let mut p = panel("owner", outgoing(State::Expired, "old", Some(1), false));
    let t = p.begin_read();
    let i = p.choose(Action::Invite, NOW).unwrap();
    for n in 0..4 {
        let mut s = scope("owner");
        match n {
            0 => s.actor = "guest".into(),
            1 => s.session += 1,
            2 => s.workspace = "other".into(),
            _ => s.room = "other".into(),
        };
        let mut other = Panel::new(s);
        other.begin_read();
        other.begin_read();
        assert!(!other.apply(&t, known(incoming("bad", 400))));
        assert!(!other.finish(&i, ResultKind::Recorded));
    }
}

#[test]
fn stale_physical_buttons_and_old_decline_warning_never_target_a_replacement() {
    let mut p = panel("guest", incoming("old", 400));
    let button = p.choices(NOW)[0].clone();
    read(&mut p, incoming("next", 420));
    assert!(p.click(&button, NOW).is_none());
    assert!(p.click(&p.choices(NOW)[0].clone(), NOW).is_some());
    let mut p = panel("owner", outgoing(State::Declined, "old", Some(100), true));
    let button = p.choices(NOW)[0].clone();
    assert!(p.click(&button, NOW).is_none());
    let old_question = p.question().unwrap();
    read(&mut p, outgoing(State::Expired, "next", Some(200), true));
    assert!(p.click(&p.choices(NOW)[0].clone(), NOW).is_none());
    assert!(p.answer(&old_question, true, NOW).is_none());
    let new = p.question().unwrap();
    assert!(p.answer(&new, false, NOW).is_none());
    assert!(p.question().is_none());
}

#[test]
fn mismatched_participant_or_expired_creator_seat_is_not_authority() {
    for mut v in [
        outgoing(State::Expired, "v", Some(1), false),
        outgoing(State::Declined, "v", Some(1), true),
    ] {
        if let View::Outgoing {
            member,
            current_creator_seat,
            state,
            ..
        } = &mut v
        {
            if *state == State::Declined {
                *current_creator_seat = false;
            } else {
                *member = "peer".into();
            }
        }
        let p = panel("owner", v);
        assert_eq!(p.notice(NOW), Notice::Unknown);
        assert!(p.actions(NOW).is_empty());
    }
    let mut v = incoming("current", 400);
    if let View::Incoming { recipient, .. } = &mut v {
        *recipient = "peer".into();
    }
    let p = panel("guest", v);
    assert_eq!(p.notice(NOW), Notice::Unknown);
}

#[test]
fn own_joined_seat_requires_authoritative_evidence_not_just_a_receipt_or_no_invitation() {
    let mut p = panel("guest", incoming("fresh", 420));
    let pressed = p.choose(Action::Join, NOW).unwrap();
    p.finish(&pressed, ResultKind::Recorded);
    assert_eq!(p.notice(NOW), Notice::Recorded);
    read(&mut p, View::NoInvitation);
    assert_eq!(p.notice(NOW), Notice::Absent);
    read(
        &mut p,
        View::OwnJoinedSeat {
            member: "peer".into(),
        },
    );
    assert_eq!(p.notice(NOW), Notice::Unknown);
    read(
        &mut p,
        View::OwnJoinedSeat {
            member: "guest".into(),
        },
    );
    assert_eq!(p.notice(NOW), Notice::Accepted);
    assert!(p.actions(NOW).is_empty());
}

#[test]
fn only_explicit_dedicated_capability_is_positive_other_values_are_unknown() {
    assert_eq!(
        Capability::from_probe(Probe::Value("group_control_reinvite_v1")),
        Capability::Reinvite
    );
    for wrong in [
        "",
        "group_control_v1",
        "true",
        "online",
        "group_control_reinvite_v1 ",
    ] {
        assert_eq!(
            Capability::from_probe(Probe::Value(wrong)),
            Capability::Unknown
        );
    }
    assert_eq!(Capability::from_probe(Probe::Failed), Capability::Unknown);
    assert_eq!(
        Capability::from_probe(Probe::ConfirmedAbsent),
        Capability::Legacy
    );
}
