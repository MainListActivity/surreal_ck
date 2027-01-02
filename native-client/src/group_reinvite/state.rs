//! Presentation only: no RPC, credentials, timer, persistent data or automatic actions.
//! Each card belongs to one target in the immutable original roster. The
//! authenticated workspace adapter supplies scoped views and interprets explicit intents.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Scope {
    pub workspace: String,
    pub room: String,
    pub actor: String,
    pub session: u64,
    pub creator: String,
    pub target: String,
    pub roster: Vec<(String, String)>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Capability {
    Unknown,
    Legacy,
    Reinvite,
}

/// Only the dedicated capability response counts. A transport/error result
/// must not be mistaken for positive evidence of an older workspace.
pub(crate) enum Probe<'a> {
    Value(&'a str),
    ConfirmedAbsent,
    Failed,
}
impl Capability {
    pub fn from_probe(probe: Probe<'_>) -> Self {
        match probe {
            Probe::Value("group_control_reinvite_v1") => Self::Reinvite,
            Probe::ConfirmedAbsent => Self::Legacy,
            Probe::Value(_) | Probe::Failed => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Access {
    Unknown,
    ReadOnly,
    Writable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum State {
    Pending,
    Declined,
    Withdrawn,
    Expired,
    Unavailable,
    Accepted,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Generation(pub String); // Empty denotes an original invitation; otherwise opaque.

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum View {
    Unknown,
    NoInvitation,
    OwnJoinedSeat {
        member: String,
    },
    // This row comes from the creator's own outgoing snapshot for this target.
    Outgoing {
        member: String,
        current_creator_seat: bool,
        generation: Generation,
        state: State,
        until: Option<u64>,
        previously_rejected: bool,
    },
    // Only the target sees their own current invitation; no rejection history.
    Incoming {
        recipient: String,
        generation: Generation,
        until: u64,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Snapshot {
    pub capability: Capability,
    pub access: Access,
    pub view: View,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            capability: Capability::Unknown,
            access: Access::Unknown,
            view: View::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Action {
    Invite,
    Join,
    Decline,
    Withdraw,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Choice {
    pub scope: Scope,
    pub action: Action,
    pub expected: Generation,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Intent {
    pub scope: Scope,
    pub action: Action,
    pub expected: Generation,
    pub acknowledge_rejection: bool,
    // Local correlation only. Never use this number as a wire nonce or an identity.
    pub serial: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ResultKind {
    Recorded,
    Uncertain,
    RateLimited,
    Conflict,
    Unavailable,
    Denied,
    RejectionAckRequired,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Notice {
    Unknown,
    Legacy,
    ReadOnly,
    Absent,
    Pending,
    Expired,
    Declined,
    Withdrawn,
    Unavailable,
    Accepted,
    Incoming,
    IncomingExpired,
    DeclineWait,
    WithdrawWait,
    AskAgain,
    Working,
    Recorded,
    Uncertain,
    RateLimited,
    Conflict,
    Failed,
    Denied,
    RejectionAckRequired,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Read {
    scope: Scope,
    serial: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Panel {
    scope: Scope,
    fresh: Snapshot,
    read: u64,
    write: u64,
    seen_read: u64,
    prompt: Option<Generation>,
    outstanding: Option<(Intent, Option<ResultKind>)>,
}

impl Panel {
    pub fn new(scope: Scope) -> Self {
        Self {
            scope,
            fresh: Snapshot::default(),
            read: 0,
            write: 0,
            seen_read: 0,
            prompt: None,
            outstanding: None,
        }
    }
    pub fn scope(&self) -> &Scope {
        &self.scope
    }
    pub fn begin_read(&mut self) -> Read {
        self.read = self.read.checked_add(1).expect("read sequence exhausted");
        Read {
            scope: self.scope.clone(),
            serial: self.read,
        }
    }
    fn scoped(&self) -> bool {
        use std::collections::BTreeSet;
        let k = &self.scope;
        let members: BTreeSet<_> = k.roster.iter().map(|(id, _)| id).collect();
        !k.room.is_empty()
            && !k.workspace.is_empty()
            && !k.actor.is_empty()
            && !k.creator.is_empty()
            && !k.target.is_empty()
            && k.creator != k.target
            && !members.iter().any(|member| member.is_empty())
            && (3..=8).contains(&members.len())
            && members.len() == k.roster.len()
            && members.contains(&k.creator)
            && members.contains(&k.target)
            && members.contains(&k.actor)
    }
    fn safe_view(&self, incoming: &Snapshot) -> bool {
        if !self.scoped()
            || incoming.capability != Capability::Reinvite
            || incoming.access != Access::Writable
        {
            return false;
        }
        match &incoming.view {
            View::Outgoing {
                member,
                current_creator_seat,
                state,
                until,
                ..
            } => {
                *current_creator_seat
                    && member == &self.scope.target
                    && self.scope.actor == self.scope.creator
                    && match state {
                        State::Accepted | State::Unavailable => until.is_none(),
                        _ => until.is_some_and(|t| t > 0),
                    }
            }
            View::Incoming {
                recipient, until, ..
            } => {
                recipient == &self.scope.target
                    && self.scope.actor == self.scope.target
                    && *until > 0
            }
            View::OwnJoinedSeat { member } => {
                member == &self.scope.target && self.scope.actor == self.scope.target
            }
            View::NoInvitation => self.scope.actor == self.scope.target,
            View::Unknown => false,
        }
    }
    /// The read ticket identifies the exact workspace, session, room and recipient.
    /// A superseded or duplicate completion cannot revive an old offer or a warning.
    pub fn apply(&mut self, ticket: &Read, mut incoming: Snapshot) -> bool {
        if ticket.scope != self.scope
            || ticket.serial != self.read
            || ticket.serial == self.seen_read
        {
            return false;
        }
        self.seen_read = ticket.serial;
        if !self.safe_view(&incoming) {
            incoming.view = View::Unknown;
        }
        let changed = self.fresh != incoming;
        if changed {
            self.prompt = None;
        }
        if let Some((intent, result)) = &self.outstanding {
            // A late identical refresh, even one started after a write, does not prove
            // the write failed. Only an authoritative transition or known rejection
            // allows a fresh action. No automatic resend, even after a lost result.
            let diagnosed = matches!(
                result,
                Some(
                    ResultKind::RateLimited
                        | ResultKind::Conflict
                        | ResultKind::Unavailable
                        | ResultKind::Denied
                        | ResultKind::RejectionAckRequired
                )
            );
            let transitioned = match &incoming.view {
                View::Outgoing {
                    generation, state, ..
                } => {
                    generation != &intent.expected
                        || *state == State::Accepted
                        || (intent.action == Action::Withdraw && *state != State::Pending)
                }
                View::Incoming { generation, .. } => generation != &intent.expected,
                View::NoInvitation | View::OwnJoinedSeat { .. } => {
                    matches!(intent.action, Action::Join | Action::Decline)
                }
                View::Unknown => false,
            };
            if transitioned || diagnosed {
                self.outstanding = None;
            }
        }
        self.fresh = incoming;
        true
    }
    fn options(&self, now: u64) -> (Notice, Option<&Generation>, Vec<Action>, bool) {
        use {Action as A, Notice as N};
        match (self.fresh.capability, self.fresh.access) {
            (_, Access::ReadOnly) => return (N::ReadOnly, None, vec![], false),
            (Capability::Legacy, _) => return (N::Legacy, None, vec![], false),
            (Capability::Unknown, _) | (_, Access::Unknown) => {
                return (N::Unknown, None, vec![], false);
            }
            _ => {}
        }
        match &self.fresh.view {
            View::Unknown => (N::Unknown, None, vec![], false),
            View::OwnJoinedSeat { .. } => (N::Accepted, None, vec![], false),
            View::NoInvitation => (N::Absent, None, vec![], false),
            View::Incoming {
                generation, until, ..
            } if now < *until => (
                N::Incoming,
                Some(generation),
                vec![A::Join, A::Decline],
                false,
            ),
            View::Incoming { .. } => (N::IncomingExpired, None, vec![], false),
            View::Outgoing {
                generation,
                state,
                until,
                previously_rejected,
                ..
            } => {
                let active = until.is_some_and(|end| now < end);
                let (notice, actions) = match state {
                    State::Accepted => (N::Accepted, vec![]),
                    State::Pending if active => (N::Pending, vec![A::Withdraw]),
                    State::Expired if active => (N::Unknown, vec![]),
                    State::Pending | State::Expired => (N::Expired, vec![A::Invite]),
                    State::Declined if active => (N::DeclineWait, vec![]),
                    State::Declined => (N::Declined, vec![A::Invite]),
                    State::Withdrawn if active => (N::WithdrawWait, vec![]),
                    State::Withdrawn => (N::Withdrawn, vec![A::Invite]),
                    State::Unavailable => (N::Unavailable, vec![A::Invite]),
                };
                (
                    notice,
                    Some(generation),
                    actions,
                    *previously_rejected || *state == State::Declined,
                )
            }
        }
    }
    pub fn notice(&self, now: u64) -> Notice {
        let (base, version, _, _) = self.options(now);
        if version.is_none() {
            return base;
        }
        if let Some((_, result)) = &self.outstanding {
            return match result {
                None => Notice::Working,
                Some(ResultKind::Recorded) => Notice::Recorded,
                Some(ResultKind::Uncertain) => Notice::Uncertain,
                Some(ResultKind::RateLimited) => Notice::RateLimited,
                Some(ResultKind::Conflict) => Notice::Conflict,
                Some(ResultKind::Unavailable) => Notice::Failed,
                Some(ResultKind::Denied) => Notice::Denied,
                Some(ResultKind::RejectionAckRequired) => Notice::RejectionAckRequired,
            };
        }
        if self.prompt.is_some() {
            Notice::AskAgain
        } else {
            base
        }
    }
    pub fn actions(&self, now: u64) -> Vec<Action> {
        if self.outstanding.is_some() || self.prompt.is_some() {
            vec![]
        } else {
            self.options(now).2
        }
    }
    // Bind the physical control to its displayed generation. A stale pointer/key event
    // must not accept or withdraw the replacement invitation that just arrived.
    pub fn choices(&self, now: u64) -> Vec<Choice> {
        self.actions(now)
            .into_iter()
            .filter_map(|action| {
                Some(Choice {
                    scope: self.scope.clone(),
                    action,
                    expected: self.options(now).1?.clone(),
                })
            })
            .collect()
    }
    pub fn click(&mut self, choice: &Choice, now: u64) -> Option<Intent> {
        if !self.choices(now).contains(choice) {
            return None;
        }
        self.choose(choice.action, now)
    }
    pub fn question(&self) -> Option<Choice> {
        Some(Choice {
            scope: self.scope.clone(),
            action: Action::Invite,
            expected: self.prompt.clone()?,
        })
    }
    pub fn answer(&mut self, choice: &Choice, yes: bool, now: u64) -> Option<Intent> {
        if self.question().as_ref() != Some(choice) {
            return None;
        }
        if yes {
            self.confirm(now)
        } else {
            self.cancel();
            None
        }
    }
    fn cancel(&mut self) {
        self.prompt = None;
    }
    fn choose(&mut self, action: Action, now: u64) -> Option<Intent> {
        if !self.actions(now).contains(&action) {
            return None;
        }
        let (_, version, _, prior) = self.options(now);
        let generation = version?.clone();
        if action == Action::Invite && prior {
            self.prompt = Some(generation);
            return None;
        }
        self.issue(action, generation, false)
    }
    fn confirm(&mut self, now: u64) -> Option<Intent> {
        let prior = self.prompt.take()?;
        let (_, version, allowed, ack) = self.options(now);
        if !allowed.contains(&Action::Invite) || !ack || version != Some(&prior) {
            return None;
        }
        self.issue(Action::Invite, prior, true)
    }
    fn issue(
        &mut self,
        action: Action,
        expected: Generation,
        acknowledge_rejection: bool,
    ) -> Option<Intent> {
        if self.outstanding.is_some() {
            return None;
        }
        self.write = self.write.checked_add(1)?;
        let intent = Intent {
            scope: self.scope.clone(),
            action,
            expected,
            acknowledge_rejection,
            serial: self.write,
        };
        self.outstanding = Some((intent.clone(), None));
        // Ignore reads already in flight when the button was pressed.
        self.begin_read();
        Some(intent)
    }
    pub fn finish(&mut self, intent: &Intent, result: ResultKind) -> bool {
        let Some((active, outcome)) = &mut self.outstanding else {
            return false;
        };
        if active != intent || outcome.is_some() {
            return false;
        }
        *outcome = Some(result);
        self.begin_read();
        true
    }
}

#[cfg(test)]
#[path = "state_tests.rs"]
mod tests;
