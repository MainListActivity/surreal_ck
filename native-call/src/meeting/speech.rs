//! Local publication permission for the authenticated meeting seat, separate
//! from exclusive device ownership. A permit is never revived after revocation
//! or its conservative deadline; recovery may create a *different* permit.
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tokio::{sync::watch, time};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpeechLoss {
    Revoked,
    Expired,
    Unconfirmed,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpeechDeadline {
    monotonic: Instant,
    wall: SystemTime,
    reason: SpeechLoss,
}

impl SpeechDeadline {
    /// Anchor remaining server authority to the start of the request, not the
    /// arrival of its response. Unix seconds have one second of uncertainty.
    pub fn from_request(
        started: Instant,
        started_wall: SystemTime,
        server_remaining: Duration,
    ) -> Option<Self> {
        let seat = server_remaining.checked_sub(Duration::from_secs(1))?;
        let maximum = Duration::from_secs(60);
        let (remaining, reason) = if seat <= maximum {
            (seat, SpeechLoss::Expired)
        } else {
            (maximum, SpeechLoss::Unconfirmed)
        };
        if remaining.is_zero() {
            return None;
        }
        Some(Self {
            monotonic: started.checked_add(remaining)?,
            wall: started_wall.checked_add(remaining)?,
            reason,
        })
    }

    fn elapsed_reason(self) -> Option<SpeechLoss> {
        self.remaining().is_zero().then_some(self.reason)
    }

    fn remaining(self) -> Duration {
        self.monotonic
            .saturating_duration_since(Instant::now())
            .min(
                self.wall
                    .duration_since(SystemTime::now())
                    .unwrap_or_default(),
            )
    }
}

#[derive(Clone, Copy, Debug)]
enum Status {
    Live(SpeechDeadline),
    Lost(SpeechLoss),
}

#[derive(Clone)]
pub struct SpeechPermit(Arc<watch::Sender<Status>>, Arc<(String, String)>);

impl std::fmt::Debug for SpeechPermit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SpeechPermit([SCOPED])")
    }
}

impl SpeechPermit {
    fn new(deadline: SpeechDeadline, room: &str, join: &str) -> Self {
        Self(
            Arc::new(watch::channel(Status::Live(deadline)).0),
            Arc::new((room.to_owned(), join.to_owned())),
        )
    }

    pub fn scope(&self) -> (&str, &str) {
        (&self.1 .0, &self.1 .1)
    }

    pub fn loss(&self) -> Option<SpeechLoss> {
        self.loss_checked(SpeechDeadline::elapsed_reason)
    }

    fn loss_checked(
        &self,
        mut elapsed: impl FnMut(SpeechDeadline) -> Option<SpeechLoss>,
    ) -> Option<SpeechLoss> {
        loop {
            let (observed, reason) = {
                // Check while holding the read lock so the observation refers
                // to a particular actual grant, rather than a replaced copy.
                let status = self.0.borrow();
                match *status {
                    Status::Live(deadline) => (deadline, elapsed(deadline)?),
                    Status::Lost(reason) => return Some(reason),
                }
            };
            if let Some(reason) = self.latch_observed_loss(observed, reason) {
                return Some(reason);
            }
            // A legitimate different renewal won the write lock. Judge its
            // current deadline afresh instead of killing it with the old read.
        }
    }

    fn latch_observed_loss(
        &self,
        observed: SpeechDeadline,
        reason: SpeechLoss,
    ) -> Option<SpeechLoss> {
        self.0.send_if_modified(|state| match *state {
            Status::Live(current) if current == observed => {
                // The old bound was already observed expired. A backwards
                // wall-clock adjustment cannot make that same grant live again.
                *state = Status::Lost(reason);
                true
            }
            _ => false,
        });
        match *self.0.borrow() {
            Status::Live(_) => None,
            Status::Lost(reason) => Some(reason),
        }
    }

    fn revoke(&self, reason: SpeechLoss) {
        self.0.send_if_modified(|state| match *state {
            Status::Live(deadline) => {
                *state = Status::Lost(if deadline.remaining().is_zero() {
                    deadline.reason
                } else {
                    reason
                });
                true
            }
            Status::Lost(_) => false,
        });
    }

    /// Ok(false) means the old grant had already been lost. A newly elapsed
    /// grant, however, must atomically latch loss on the old live permit too:
    /// the capture and send tasks hold clones, not the authority owner slot.
    fn renew(
        &self,
        next: SpeechDeadline,
        elapsed: &mut impl FnMut(SpeechDeadline) -> Option<SpeechLoss>,
    ) -> Result<bool, SpeechLoss> {
        let mut result = Ok(false);
        self.0.send_if_modified(|state| match *state {
            Status::Live(old) => {
                if let Some(reason) = elapsed(old) {
                    *state = Status::Lost(reason);
                } else if let Some(reason) = elapsed(next) {
                    *state = Status::Lost(reason);
                    result = Err(reason);
                } else {
                    *state = Status::Live(next);
                    result = Ok(true);
                }
                true
            }
            Status::Lost(_) => false,
        });
        result
    }

    /// Used by the actual capture and frame-send tasks, independently of RPC
    /// progress. The local-only short wake also checks wall time after suspend.
    pub(crate) async fn lost(&self) -> SpeechLoss {
        let mut state = self.0.subscribe();
        loop {
            if let Some(reason) = self.loss() {
                return reason;
            }
            let remaining = match *state.borrow_and_update() {
                Status::Live(deadline) => deadline.remaining(),
                Status::Lost(reason) => return reason,
            };
            tokio::select! {
                biased;
                _ = state.changed() => {},
                _ = time::sleep(remaining.min(Duration::from_millis(250))) => {},
            }
        }
    }
}

// A prejoin choice is not a new click after the room has recovered.
// Its one-use grant belongs to the first actual room entry, including failure.
struct EntryMicrophone {
    room: String,
    join: String,
    permit: Result<SpeechPermit, SpeechLoss>,
}

#[derive(Default)]
struct AuthorityState {
    permit: Option<SpeechPermit>,
    seat: Option<(String, String)>,
    entry_microphone: Option<EntryMicrophone>,
    closed: bool,
}

#[derive(Clone, Default)]
pub struct SpeechAuthority(Arc<Mutex<AuthorityState>>);

impl SpeechAuthority {
    /// Couple the actual authenticated room/join to the permit under the same
    /// lock. A delayed UI event from the previous room cannot borrow its
    /// replacement room's authority.
    pub fn confirm_for(&self, room: &str, join: &str, deadline: SpeechDeadline) -> bool {
        self.confirm_for_result(room, join, deadline).is_ok()
    }

    pub fn is_closed(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    /// Report the real grant outcome under the same lock as actor closure and
    /// scope replacement. A permanently closed actor cannot be a late success.
    pub fn confirm_for_result(
        &self,
        room: &str,
        join: &str,
        deadline: SpeechDeadline,
    ) -> Result<(), SpeechLoss> {
        self.confirm_for_checked(room, join, deadline, SpeechDeadline::elapsed_reason)
    }

    // The private clock reader keeps the actual renewal/replace path testable
    // at exact inter-check boundaries without depending on scheduler sleeps.
    fn confirm_for_checked(
        &self,
        room: &str,
        join: &str,
        deadline: SpeechDeadline,
        mut elapsed: impl FnMut(SpeechDeadline) -> Option<SpeechLoss>,
    ) -> Result<(), SpeechLoss> {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if current.closed {
            return Err(SpeechLoss::Closed);
        }
        if room.is_empty() || join.is_empty() {
            current.seat = None;
            if let Some(permit) = current.permit.take() {
                permit.revoke(SpeechLoss::Unconfirmed);
            }
            return Err(SpeechLoss::Unconfirmed);
        }
        if current.seat.as_ref().map(|(r, j)| (r.as_str(), j.as_str())) != Some((room, join)) {
            if let Some(permit) = current.permit.take() {
                permit.revoke(SpeechLoss::Closed);
            }
            current.seat = Some((room.to_owned(), join.to_owned()));
        }
        if let Some(reason) = elapsed(deadline) {
            if let Some(permit) = current.permit.take() {
                permit.revoke(reason);
            }
            return Err(reason);
        }
        if let Some(permit) = current.permit.as_ref() {
            match permit.renew(deadline, &mut elapsed) {
                Ok(true) => {
                    if let Some(reason) = elapsed(deadline) {
                        if let Some(permit) = current.permit.take() {
                            permit.revoke(reason);
                        }
                        return Err(reason);
                    }
                    return Ok(());
                }
                Err(reason) => {
                    // Retain the actual observed expiry even if wall time moved
                    // backwards after the write-lock renewal check.
                    if let Some(permit) = current.permit.take() {
                        permit.revoke(reason);
                    }
                    return Err(reason);
                }
                Ok(false) => {}
            }
        }
        // Never replace an owned permit without permanently invalidating all
        // of its outstanding clones. An already-lost permit keeps its reason.
        let replacement_loss = elapsed(deadline);
        if let Some(permit) = current.permit.take() {
            permit.revoke(replacement_loss.unwrap_or(SpeechLoss::Closed));
        }
        if let Some(reason) = replacement_loss.or_else(|| elapsed(deadline)) {
            return Err(reason);
        }
        let replacement = SpeechPermit::new(deadline, room, join);
        if let Some(reason) = elapsed(deadline) {
            replacement.revoke(reason);
            return Err(reason);
        }
        current.permit = Some(replacement);
        Ok(())
    }

    /// Called only for the first authoritative reply of an explicit entry.
    /// Later renewals must never replace this initial choice's grant.
    pub fn remember_entry_microphone(
        &self,
        room: &str,
        join: &str,
        outcome: Result<(), SpeechLoss>,
    ) {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let permit = outcome.and_then(|()| {
            if current.closed {
                return Err(SpeechLoss::Closed);
            }
            if current.seat.as_ref().map(|(r, j)| (r.as_str(), j.as_str())) != Some((room, join)) {
                return Err(SpeechLoss::Unconfirmed);
            }
            let permit = current.permit.as_ref().ok_or(SpeechLoss::Unconfirmed)?;
            if let Some(reason) = permit.loss() {
                return Err(reason);
            }
            Ok(permit.clone())
        });
        current.entry_microphone = Some(EntryMicrophone {
            room: room.to_owned(),
            join: join.to_owned(),
            permit,
        });
    }

    /// Consume the original entry grant, never the current replacement grant.
    /// A wrong-room/seat request cannot consume another entry's choice.
    pub fn take_entry_microphone(
        &self,
        room: &str,
        join: &str,
    ) -> Result<SpeechPermit, SpeechLoss> {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if current.closed {
            return Err(SpeechLoss::Closed);
        }
        if !current
            .entry_microphone
            .as_ref()
            .is_some_and(|entry| entry.room == room && entry.join == join)
        {
            return Err(SpeechLoss::Unconfirmed);
        }
        let permit = current.entry_microphone.take().unwrap().permit?;
        if let Some(reason) = permit.loss() {
            return Err(reason);
        }
        if !current
            .permit
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.0, &permit.0))
        {
            return Err(SpeechLoss::Unconfirmed);
        }
        Ok(permit)
    }

    pub fn revoke(&self, reason: SpeechLoss) {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        current.seat = None;
        current.entry_microphone = None;
        if let Some(permit) = current.permit.take() {
            permit.revoke(reason);
        }
    }

    /// Permanent actor-generation invalidation. A pending RPC cannot restore
    /// this authority after logout, workspace switch or actor shutdown.
    pub fn close(&self) {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        current.closed = true;
        current.seat = None;
        current.entry_microphone = None;
        if let Some(permit) = current.permit.take() {
            permit.revoke(SpeechLoss::Closed);
        }
    }

    pub fn permit_for(&self, room: &str, join: &str) -> Option<SpeechPermit> {
        let current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if current.seat.as_ref().map(|(r, j)| (r.as_str(), j.as_str())) != Some((room, join)) {
            return None;
        }
        current
            .permit
            .as_ref()
            .filter(|p| p.loss().is_none())
            .cloned()
    }

    pub fn accepts(&self, permit: &SpeechPermit) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .permit
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(&current.0, &permit.0) && permit.loss().is_none())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn short(ms: u64) -> SpeechDeadline {
        SpeechDeadline {
            monotonic: Instant::now() + Duration::from_millis(ms),
            wall: SystemTime::now() + Duration::from_millis(ms),
            reason: SpeechLoss::Expired,
        }
    }

    #[test]
    fn entry_microphone_is_one_use_and_never_borrows_a_recovered_grant() {
        let gate = SpeechAuthority::default();
        let original = short(30_000);
        assert!(gate.confirm_for("room", "join", original));
        gate.remember_entry_microphone("room", "join", Ok(()));
        assert!(matches!(
            gate.take_entry_microphone("room", "wrong-join"),
            Err(SpeechLoss::Unconfirmed)
        ));
        assert!(matches!(
            gate.take_entry_microphone("wrong-room", "join"),
            Err(SpeechLoss::Unconfirmed)
        ));
        // A healthy renewal keeps the SAME grant and the original choice.
        assert!(gate.confirm_for("room", "join", short(31_000)));
        let first = gate.take_entry_microphone("room", "join").unwrap();
        assert!(gate.accepts(&first));
        assert!(matches!(
            gate.take_entry_microphone("room", "join"),
            Err(SpeechLoss::Unconfirmed)
        ));

        let gate = SpeechAuthority::default();
        assert!(gate.confirm_for("room", "join", original));
        gate.remember_entry_microphone("room", "join", Ok(()));
        let old = gate.permit_for("room", "join").unwrap();
        // The old grant is observed expired during the renewal, but the newer
        // reply is valid. This is the silent replacement case without capture.
        gate.confirm_for_checked("room", "join", short(40_000), |deadline| {
            if deadline == original {
                Some(SpeechLoss::Expired)
            } else {
                deadline.elapsed_reason()
            }
        })
        .unwrap();
        assert_eq!(old.loss(), Some(SpeechLoss::Expired));
        assert!(matches!(
            gate.take_entry_microphone("room", "join"),
            Err(SpeechLoss::Expired)
        ));
        let explicit = gate.permit_for("room", "join").unwrap();
        assert!(gate.accepts(&explicit));
        assert!(!gate.accepts(&old));

        // New seats/actors cannot borrow a stale initial entry selection.
        gate.revoke(SpeechLoss::Closed);
        assert!(gate.confirm_for("next-room", "next-join", short(30_000)));
        gate.remember_entry_microphone("next-room", "next-join", Ok(()));
        assert!(matches!(
            gate.take_entry_microphone("room", "join"),
            Err(SpeechLoss::Unconfirmed)
        ));
        gate.close();
        assert!(matches!(
            gate.take_entry_microphone("next-room", "next-join"),
            Err(SpeechLoss::Closed)
        ));
    }

    #[test]
    fn an_observed_expiry_survives_wall_rollback_but_not_a_different_valid_renewal() {
        let old = short(30_000);
        let permit = SpeechPermit::new(old, "room", "join");
        // Model a real wall-clock observation past the bound. The ordinary
        // clock now appears live again, but the exact observed grant is lost.
        assert!(old.elapsed_reason().is_none());
        assert_eq!(
            permit.loss_checked(|deadline| {
                assert_eq!(deadline, old);
                Some(SpeechLoss::Expired)
            }),
            Some(SpeechLoss::Expired)
        );
        assert_eq!(permit.loss(), Some(SpeechLoss::Expired));
        assert_eq!(permit.clone().loss(), Some(SpeechLoss::Expired));
        permit.revoke(SpeechLoss::Closed);
        assert_eq!(permit.loss(), Some(SpeechLoss::Expired));

        let permit = SpeechPermit::new(old, "room", "join");
        let fresh = short(45_000);
        // Exact controlled ordering: old expiry observed, different healthy
        // renewal takes the write lock, then the old observer tries to latch.
        // It must not revoke the now-valid updated grant.
        assert_eq!(
            permit.renew(fresh, &mut SpeechDeadline::elapsed_reason),
            Ok(true)
        );
        assert_eq!(permit.latch_observed_loss(old, SpeechLoss::Expired), None);
        assert!(permit.loss().is_none());
        assert_eq!(
            permit.latch_observed_loss(fresh, SpeechLoss::Unconfirmed),
            Some(SpeechLoss::Unconfirmed)
        );
        assert_eq!(permit.loss(), Some(SpeechLoss::Unconfirmed));
    }

    #[tokio::test]
    async fn new_grant_expiring_inside_renewal_cannot_leave_old_capture_clone_live() {
        let gate = SpeechAuthority::default();
        let prior = short(30_000);
        assert!(gate.confirm_for("room", "join", prior));
        let captured = gate.permit_for("room", "join").unwrap();
        let next = SpeechDeadline {
            reason: SpeechLoss::Unconfirmed,
            ..short(20_000)
        };
        let mut next_checks = 0;
        let result = gate.confirm_for_checked("room", "join", next, |candidate| {
            if candidate.monotonic == next.monotonic {
                next_checks += 1;
                // The first check is fresh, the actual renew check observes
                // expiry, then a wall-clock correction could appear fresh.
                (next_checks == 2).then_some(candidate.reason)
            } else {
                candidate.elapsed_reason()
            }
        });
        assert_eq!(next_checks, 2);
        assert_eq!(result, Err(SpeechLoss::Unconfirmed));
        assert_eq!(captured.loss(), Some(SpeechLoss::Unconfirmed));
        // This is the same sticky loss awaited by live capture and per-frame
        // send tasks; they no longer have a valid clone despite a clock jump.
        assert_eq!(
            time::timeout(Duration::from_millis(100), captured.lost())
                .await
                .unwrap(),
            SpeechLoss::Unconfirmed
        );
        assert!(gate.permit_for("room", "join").is_none());
        assert!(gate.confirm_for("room", "join", short(30_000)));
        let fresh = gate.permit_for("room", "join").unwrap();
        assert!(!gate.accepts(&captured));
        assert!(gate.accepts(&fresh));
        assert!(gate.confirm_for("room", "join", short(25_000)));
        assert!(gate.accepts(&fresh)); // healthy same grant is not interrupted
        gate.close();
        assert_eq!(fresh.loss(), Some(SpeechLoss::Closed));
        assert_eq!(
            gate.confirm_for_result("room", "join", short(30_000)),
            Err(SpeechLoss::Closed)
        );
    }

    #[test]
    fn actual_renewal_of_a_still_live_clone_latches_directly_observed_expiry() {
        let old = SpeechPermit::new(short(30_000), "room", "join");
        let clone = old.clone();
        let expired = SpeechDeadline {
            reason: SpeechLoss::Expired,
            ..short(0)
        };
        assert_eq!(
            old.renew(expired, &mut SpeechDeadline::elapsed_reason),
            Err(SpeechLoss::Expired)
        );
        assert_eq!(clone.loss(), Some(SpeechLoss::Expired));
        clone.revoke(SpeechLoss::Closed);
        assert_eq!(old.loss(), Some(SpeechLoss::Expired));
    }

    #[tokio::test]
    async fn valid_renewal_preserves_only_the_original_live_permit() {
        let gate = SpeechAuthority::default();
        assert!(gate.permit_for("room", "join").is_none());
        assert!(gate.confirm_for("room", "join", short(500)));
        let active = gate.permit_for("room", "join").unwrap();
        assert!(gate.confirm_for("room", "join", short(1000)));
        assert!(gate.accepts(&active));
        // A single failed request does not call confirm/revoke, and cannot
        // advance the existing deadline.
        time::sleep(Duration::from_millis(600)).await;
        assert!(gate.accepts(&active));
        assert_eq!(active.lost().await, SpeechLoss::Expired);
        assert!(!gate.accepts(&active));
        assert!(gate.confirm_for("room", "join", short(200)));
        assert!(gate.permit_for("room", "join").is_some());
        assert_eq!(active.loss(), Some(SpeechLoss::Expired));
        assert!(!gate.accepts(&active));
    }

    #[tokio::test]
    async fn explicit_revocation_is_immediate_and_old_permit_never_revives() {
        let gate = SpeechAuthority::default();
        assert!(gate.confirm_for("room", "join", short(500)));
        let active = gate.permit_for("room", "join").unwrap();
        gate.revoke(SpeechLoss::Revoked);
        assert_eq!(active.lost().await, SpeechLoss::Revoked);
        assert!(gate.permit_for("room", "join").is_none());
        assert!(gate.confirm_for("room", "join", short(200)));
        assert!(!gate.accepts(&active));
        assert!(gate.accepts(&gate.permit_for("room", "join").unwrap()));
        let restored = gate.permit_for("room", "join").unwrap();
        gate.close();
        assert!(!gate.confirm_for("room", "join", short(500)));
        assert_eq!(restored.loss(), Some(SpeechLoss::Closed));
    }

    #[test]
    fn stale_visible_room_or_join_never_obtains_replacement_permit() {
        let gate = SpeechAuthority::default();
        assert!(gate.confirm_for("room-a", "join-a", short(1000)));
        let old = gate.permit_for("room-a", "join-a").unwrap();
        assert!(gate.permit_for("room-a", "join-b").is_none());
        assert!(gate.confirm_for("room-b", "join-b", short(1000)));
        assert_eq!(old.loss(), Some(SpeechLoss::Closed));
        assert!(gate.permit_for("room-a", "join-a").is_none());
        assert!(!gate.accepts(&old));
        let next = gate.permit_for("room-b", "join-b").unwrap();
        assert!(gate.accepts(&next));
        assert!(gate.confirm_for("room-b", "join-c", short(1000)));
        assert!(!gate.accepts(&next));
        assert!(gate.permit_for("room-b", "join-b").is_none());
        let current = gate.permit_for("room-b", "join-c").unwrap();
        assert!(!gate.confirm_for("", "join-c", short(1000)));
        assert_eq!(current.loss(), Some(SpeechLoss::Unconfirmed));
        assert!(gate.permit_for("room-b", "join-c").is_none());
    }

    #[test]
    fn request_start_and_earlier_clock_bound_are_required() {
        let now = Instant::now();
        let wall = SystemTime::now();
        let gate = SpeechAuthority::default();
        let too_late = SpeechDeadline::from_request(
            now - Duration::from_secs(4),
            wall - Duration::from_secs(4),
            Duration::from_secs(3),
        )
        .unwrap();
        assert!(!gate.confirm_for("room", "join", too_late));
        assert!(SpeechDeadline::from_request(now, wall, Duration::from_secs(1)).is_none());
        let maximum = SpeechDeadline::from_request(now, wall, Duration::from_secs(90)).unwrap();
        assert_eq!(maximum.monotonic, now + Duration::from_secs(60));
        assert_eq!(maximum.reason, SpeechLoss::Unconfirmed);
        let bad_wall = SpeechDeadline {
            wall: wall - Duration::from_secs(1),
            ..maximum
        };
        assert!(!gate.confirm_for("room", "join", bad_wall));
    }
}
