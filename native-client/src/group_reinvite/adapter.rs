//! Scope-bound UI projection of the verified 128 wire. No network or mutation.
use super::state as ri;
use std::collections::{BTreeMap, BTreeSet};
use surreal_ck_native_identity::group_control::{self as gc, reinvite as wire128};

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct InvitationControls {
    pub capability: ri::Capability,
    pub access: ri::Access,
    pub workspace: String,
    pub actor: String,
    pub session: u64,
    pub read: u64,
    pub server_now: u64,
    pub incoming: BTreeMap<String, wire128::InviteV2>,
    pub outgoing: BTreeMap<String, wire128::ViewV2>,
    pub uncertain: BTreeSet<(String, String)>,
    pub joined: BTreeSet<String>,
}

fn group_matches(scope: &ri::Scope, group: &gc::Group) -> bool {
    group.validate(&scope.actor).is_ok()
        && group.id == scope.room
        && group.creator == scope.creator
        && group.roster.len() == scope.roster.len()
        && group.roster.iter().collect::<BTreeSet<_>>()
            == scope
                .roster
                .iter()
                .map(|(id, _)| id)
                .collect::<BTreeSet<_>>()
}
pub(crate) fn project(scope: &ri::Scope, controls: &InvitationControls) -> ri::Snapshot {
    let valid = scope.workspace == controls.workspace
        && scope.actor == controls.actor
        && scope.session == controls.session;
    let view = if !valid
        || controls
            .uncertain
            .contains(&(scope.room.clone(), scope.target.clone()))
    {
        ri::View::Unknown
    } else if scope.actor == scope.creator {
        controls
            .outgoing
            .get(&scope.room)
            .filter(|v| {
                group_matches(scope, &v.group)
                    && v.own_state == gc::State::Accepted
                    && v.joined.iter().any(|seat| {
                        seat.member == scope.actor && seat.lease_expires_unix > controls.server_now
                    })
            })
            .and_then(|v| v.outgoing(&scope.target))
            .filter(|row| wire128::valid_generation(&row.invite_generation))
            .and_then(|r| {
                let state = match r.state {
                    gc::State::Pending => ri::State::Pending,
                    gc::State::Accepted => ri::State::Accepted,
                    gc::State::Rejected => ri::State::Declined,
                    gc::State::Revoked => ri::State::Withdrawn,
                    gc::State::Expired => ri::State::Expired,
                    gc::State::Unavailable => ri::State::Unavailable,
                    gc::State::Left => return None,
                };
                Some(ri::View::Outgoing {
                    member: r.member.clone(),
                    current_creator_seat: true,
                    generation: ri::Generation(r.invite_generation.clone()),
                    state,
                    until: r.invite_expires_unix,
                    previously_rejected: r.previously_rejected,
                })
            })
            .unwrap_or(ri::View::Unknown)
    } else if scope.actor == scope.target {
        controls
            .incoming
            .get(&scope.room)
            .filter(|i| {
                group_matches(scope, &i.group)
                    && wire128::valid_generation(&i.invite_generation)
                    && i.expires_unix > controls.server_now
            })
            .map(|i| ri::View::Incoming {
                recipient: scope.actor.clone(),
                generation: ri::Generation(i.invite_generation.clone()),
                until: i.expires_unix,
            })
            .unwrap_or_else(|| {
                if controls.joined.contains(&scope.room) {
                    ri::View::OwnJoinedSeat {
                        member: scope.actor.clone(),
                    }
                } else {
                    ri::View::NoInvitation
                }
            })
    } else {
        ri::View::Unknown
    };
    ri::Snapshot {
        capability: if valid {
            controls.capability
        } else {
            ri::Capability::Unknown
        },
        access: if valid {
            controls.access
        } else {
            ri::Access::Unknown
        },
        view,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scope(actor: &str) -> ri::Scope {
        ri::Scope {
            workspace: "ws".into(),
            room: "0".repeat(64),
            actor: actor.into(),
            session: 3,
            creator: "a".into(),
            target: "c".into(),
            roster: ["a", "b", "c"]
                .into_iter()
                .map(|id| (id.into(), id.into()))
                .collect(),
        }
    }
    fn controls(actor: &str) -> InvitationControls {
        InvitationControls {
            capability: ri::Capability::Reinvite,
            access: ri::Access::Writable,
            workspace: "ws".into(),
            actor: actor.into(),
            session: 3,
            read: 1,
            server_now: 360,
            incoming: Default::default(),
            outgoing: Default::default(),
            joined: Default::default(),
            uncertain: Default::default(),
        }
    }
    fn group(s: &ri::Scope) -> gc::Group {
        gc::Group {
            id: s.room.clone(),
            name: "Synthetic test".into(),
            creator: s.creator.clone(),
            roster: s.roster.iter().map(|(id, _)| id.clone()).collect(),
        }
    }
    fn load(s: &ri::Scope, c: &InvitationControls) -> ri::Panel {
        let mut panel = ri::Panel::new(s.clone());
        let read = panel.begin_read();
        assert!(panel.apply(&read, project(s, c)));
        panel
    }
    #[test]
    fn authenticated_projection_does_not_revive_wrong_scope_or_generation() {
        let s = scope("a");
        let mut c = controls("a");
        let mut g = group(&s);
        let row = wire128::OutgoingV2 {
            member: "c".into(),
            state: gc::State::Rejected,
            invite_generation: "1".repeat(64),
            invite_expires_unix: Some(340),
            previously_rejected: true,
        };
        c.outgoing.insert(
            s.room.clone(),
            wire128::ViewV2 {
                group: g.clone(),
                revision: 7,
                joined: vec![gc::Seat {
                    member: "a".into(),
                    epoch: "a".repeat(64),
                    lease_expires_unix: 420,
                }],
                own_state: gc::State::Accepted,
                outgoing: Some(vec![row]),
            },
        );
        let mut panel = load(&s, &c);
        let old = panel.choices(c.server_now).remove(0);
        assert!(panel.click(&old, c.server_now).is_none());
        assert_eq!(panel.notice(c.server_now), ri::Notice::AskAgain);
        let row = c
            .outgoing
            .get_mut(&s.room)
            .unwrap()
            .outgoing
            .as_mut()
            .unwrap()
            .first_mut()
            .unwrap();
        row.invite_generation = "2".repeat(64);
        row.state = gc::State::Pending;
        row.invite_expires_unix = Some(480);
        let ticket = panel.begin_read();
        assert!(panel.apply(&ticket, project(&s, &c)));
        assert!(panel.answer(&old, true, c.server_now).is_none());
        assert!(panel.click(&old, c.server_now).is_none());
        assert_eq!(panel.actions(c.server_now), vec![ri::Action::Withdraw]);
        c.uncertain.insert((s.room.clone(), s.target.clone()));
        assert!(load(&s, &c).actions(c.server_now).is_empty());
        c.uncertain.clear();
        c.session += 1;
        assert!(load(&s, &c).actions(c.server_now).is_empty());
        c.session -= 1;
        c.workspace = "other".into();
        assert!(load(&s, &c).actions(c.server_now).is_empty());
        c.workspace = s.workspace.clone();
        g.roster[1] = "d".into();
        c.outgoing.get_mut(&s.room).unwrap().group = g;
        assert!(load(&s, &c).actions(c.server_now).is_empty());
        c.access = ri::Access::ReadOnly;
        assert_eq!(load(&s, &c).notice(c.server_now), ri::Notice::ReadOnly);
    }
    #[test]
    fn actual_recipient_projection_uses_only_own_current_metadata() {
        let s = scope("c");
        let mut c = controls("c");
        c.incoming.insert(
            s.room.clone(),
            wire128::InviteV2 {
                group: group(&s),
                invite_generation: "3".repeat(64),
                expires_unix: 420,
            },
        );
        let mut panel = load(&s, &c);
        let old = panel
            .choices(c.server_now)
            .into_iter()
            .find(|v| v.action == ri::Action::Join)
            .unwrap();
        c.incoming.get_mut(&s.room).unwrap().invite_generation = "4".repeat(64);
        let read = panel.begin_read();
        assert!(panel.apply(&read, project(&s, &c)));
        assert!(panel.click(&old, c.server_now).is_none());
        assert!(
            panel
                .choices(c.server_now)
                .iter()
                .all(|v| v.expected.0 == "4".repeat(64))
        );
        c.incoming.clear();
        assert_eq!(load(&s, &c).notice(c.server_now), ri::Notice::Absent);
        assert!(load(&s, &c).actions(c.server_now).is_empty());
        c.capability = ri::Capability::Legacy;
        assert_eq!(load(&s, &c).notice(c.server_now), ri::Notice::Legacy);
        c.capability = ri::Capability::Unknown;
        assert_eq!(load(&s, &c).notice(c.server_now), ri::Notice::Unknown);
    }
}
