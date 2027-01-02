//! Publication authority derives only from the current authenticated room/seat
//! read. A local device lease is never proof of server authorization.
use std::time::{Duration, Instant, SystemTime};
use surreal_ck_native_call::meeting::{SpeechAuthority, SpeechDeadline, SpeechLoss};
use surreal_ck_native_identity::meeting::{RoomStatus, Snapshot as SeatSnapshot};
use surreal_ck_native_signaling::Error as SignalingError;

#[derive(Clone, Copy)]
pub(super) struct RequestStart {
    pub(super) monotonic: Instant,
    pub(super) wall: SystemTime,
}

impl RequestStart {
    pub(super) fn now() -> Self {
        Self {
            monotonic: Instant::now(),
            wall: SystemTime::now(),
        }
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct SpeechSeat {
    workspace: String,
    room: String,
    join: String,
    member: String,
}

pub(super) fn seat_failure(error: &SignalingError) -> Option<SpeechLoss> {
    match error {
        SignalingError::Denied | SignalingError::NotFound => Some(SpeechLoss::Revoked),
        SignalingError::Expired => Some(SpeechLoss::Expired),
        SignalingError::Identity | SignalingError::Binding => Some(SpeechLoss::Unconfirmed),
        _ => None, // A transient network/database failure is not revocation.
    }
}

pub(super) struct SeatIdentity<'a> {
    pub(super) workspace: &'a str,
    pub(super) member: &'a str,
    pub(super) expires_unix: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SeatConfirmation {
    Live,
    Blocked(SpeechLoss),
}

pub(super) fn confirm_speech_seat(
    speech: &SpeechAuthority,
    binding: &mut Option<SpeechSeat>,
    identity: &SeatIdentity<'_>,
    snapshot: Option<&SeatSnapshot>,
    requested: RequestStart,
    establishing: bool,
) -> Result<SeatConfirmation, SpeechLoss> {
    let check = (|| {
        if speech.is_closed() {
            return Err(SpeechLoss::Closed);
        }
        let snapshot = snapshot.ok_or(SpeechLoss::Unconfirmed)?;
        if snapshot.workspace != identity.workspace {
            return Err(SpeechLoss::Unconfirmed);
        }
        if snapshot.room.status != RoomStatus::Open {
            return Err(SpeechLoss::Revoked);
        }
        let join = snapshot.local_join.as_ref().ok_or(SpeechLoss::Revoked)?;
        let seat = snapshot
            .members
            .iter()
            .find(|m| m.join_id == *join && m.member == identity.member)
            .ok_or(SpeechLoss::Revoked)?;
        let next = SpeechSeat {
            workspace: snapshot.workspace.clone(),
            room: snapshot.room.id.clone(),
            join: join.clone(),
            member: identity.member.to_owned(),
        };
        if !establishing && binding.as_ref() != Some(&next) {
            return Err(SpeechLoss::Revoked);
        }
        if binding.as_ref() != Some(&next) {
            speech.revoke(SpeechLoss::Closed);
            *binding = Some(next);
        }
        let remaining = seat
            .lease_expires_unix
            .min(snapshot.room.expires_unix)
            .min(identity.expires_unix)
            .checked_sub(snapshot.server_unix)
            .ok_or(SpeechLoss::Expired)?;
        // Keep a valid room available for recovery even when this reply arrived
        // too late to authorize publication. A subsequent fresh check can
        // permit a NEW user action, never the original microphone.
        let deadline = SpeechDeadline::from_request(
            requested.monotonic,
            requested.wall,
            Duration::from_secs(remaining),
        );
        Ok(match deadline {
            Some(deadline) => match speech.confirm_for_result(&snapshot.room.id, join, deadline) {
                Ok(()) => SeatConfirmation::Live,
                Err(SpeechLoss::Closed) => return Err(SpeechLoss::Closed),
                Err(reason) => SeatConfirmation::Blocked(reason),
            },
            None if speech.is_closed() => return Err(SpeechLoss::Closed),
            None => {
                speech.revoke(SpeechLoss::Expired);
                SeatConfirmation::Blocked(SpeechLoss::Expired)
            }
        })
    })();
    if let Err(reason) = check {
        speech.revoke(reason);
        *binding = None;
    }
    check
}

#[cfg(test)]
mod tests {
    use super::*;
    use surreal_ck_native_identity::IdentityError;

    fn seat() -> SeatSnapshot {
        let snapshot: SeatSnapshot = serde_json::from_value(serde_json::json!({
            "workspace":"ws",
            "room":{"id":"a".repeat(64),"code":"MEET0001","host":"user:a","status":"open","version":1,"expires_unix":1200},
            "local_join":"b".repeat(64),
            "members":[{"member":"user:a","join_id":"b".repeat(64),"lease_expires_unix":1045}],
            "server_unix":1000,
        })).unwrap();
        snapshot.validate("ws", "user:a").unwrap();
        snapshot
    }

    fn identity(expires_unix: u64) -> SeatIdentity<'static> {
        SeatIdentity {
            workspace: "ws",
            member: "user:a",
            expires_unix,
        }
    }

    #[test]
    fn valid_renewal_old_failures_and_replacement_are_distinct() {
        let speech = SpeechAuthority::default();
        let mut binding = None;
        let mut snapshot = seat();
        let who = identity(1150);
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                true
            ),
            Ok(SeatConfirmation::Live)
        );
        let old = speech.permit_for(&"a".repeat(64), &"b".repeat(64)).unwrap();
        for failure in [
            SignalingError::Retry,
            SignalingError::Database,
            SignalingError::RateLimited,
            SignalingError::Connection(IdentityError::Network),
        ] {
            assert_eq!(seat_failure(&failure), None);
            assert!(speech.accepts(&old));
        }
        snapshot.members[0].lease_expires_unix = 1046;
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Ok(SeatConfirmation::Live)
        );
        assert!(speech.accepts(&old));
        // A successful read without our exact old local join is decisive.
        snapshot.local_join = None;
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Err(SpeechLoss::Revoked)
        );
        assert_eq!(old.loss(), Some(SpeechLoss::Revoked));
        assert!(
            speech
                .permit_for(&"a".repeat(64), &"b".repeat(64))
                .is_none()
        );
        snapshot = seat();
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Err(SpeechLoss::Revoked)
        );
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                true
            ),
            Ok(SeatConfirmation::Live)
        );
        assert!(!speech.accepts(&old));
    }

    #[test]
    fn validated_v2_principal_is_not_the_legacy_user_alias() {
        let member = format!("member:{}", "c".repeat(64));
        let snapshot: SeatSnapshot = serde_json::from_value(serde_json::json!({
            "workspace":"ws",
            "room":{"id":"a".repeat(64),"code":format!("V2{}", "A".repeat(64)),"host":member,"status":"open","version":1,"expires_unix":1200},
            "local_join":"b".repeat(64),
            "members":[{"member":member,"join_id":"b".repeat(64),"lease_expires_unix":1045}],
            "server_unix":1000,
        })).unwrap();
        snapshot.validate_protocol("ws", &member, true).unwrap();
        let speech = SpeechAuthority::default();
        let mut binding = None;
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &identity(1150),
                Some(&snapshot),
                RequestStart::now(),
                true
            ),
            Err(SpeechLoss::Revoked)
        );
        let verified = SeatIdentity {
            workspace: "ws",
            member: &member,
            expires_unix: 1150,
        };
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &verified,
                Some(&snapshot),
                RequestStart::now(),
                true
            ),
            Ok(SeatConfirmation::Live)
        );
        let permit = speech.permit_for(&"a".repeat(64), &"b".repeat(64)).unwrap();
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &identity(1150),
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Err(SpeechLoss::Revoked)
        );
        assert!(!speech.accepts(&permit));
    }

    #[test]
    fn explicit_denial_identity_loss_and_expiry_are_not_network_errors() {
        assert_eq!(
            seat_failure(&SignalingError::Denied),
            Some(SpeechLoss::Revoked)
        );
        assert_eq!(
            seat_failure(&SignalingError::NotFound),
            Some(SpeechLoss::Revoked)
        );
        assert_eq!(
            seat_failure(&SignalingError::Expired),
            Some(SpeechLoss::Expired)
        );
        assert_eq!(
            seat_failure(&SignalingError::Identity),
            Some(SpeechLoss::Unconfirmed)
        );
        assert_eq!(
            seat_failure(&SignalingError::Binding),
            Some(SpeechLoss::Unconfirmed)
        );
        // Test the actual adapter's classification of identity-layer responses.
        assert_eq!(
            seat_failure(&IdentityError::MeetingDenied.into()),
            Some(SpeechLoss::Revoked)
        );
        assert_eq!(
            seat_failure(&IdentityError::SessionExpired.into()),
            Some(SpeechLoss::Unconfirmed)
        );
        assert_eq!(
            seat_failure(&IdentityError::Token.into()),
            Some(SpeechLoss::Unconfirmed)
        );
    }

    #[test]
    fn sixty_second_unconfirmed_limit_is_not_a_server_expiry() {
        let speech = SpeechAuthority::default();
        let mut binding = None;
        let mut snapshot = seat();
        snapshot.members[0].lease_expires_unix = 1100;
        let who = identity(1150);
        let now = RequestStart::now();
        let late = RequestStart {
            monotonic: now.monotonic - Duration::from_secs(61),
            wall: now.wall - Duration::from_secs(61),
        };
        assert_eq!(
            confirm_speech_seat(&speech, &mut binding, &who, Some(&snapshot), late, true),
            Ok(SeatConfirmation::Blocked(SpeechLoss::Unconfirmed))
        );
        assert!(
            speech
                .permit_for(&snapshot.room.id, snapshot.local_join.as_deref().unwrap())
                .is_none()
        );
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Ok(SeatConfirmation::Live)
        );
        speech.close();
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Err(SpeechLoss::Closed)
        );
        // even an already expired late response cannot outrank permanent actor closure.
        assert_eq!(
            confirm_speech_seat(&speech, &mut binding, &who, Some(&snapshot), late, true),
            Err(SpeechLoss::Closed)
        );
        assert!(binding.is_none());
        assert!(
            speech
                .permit_for(&snapshot.room.id, snapshot.local_join.as_deref().unwrap())
                .is_none()
        );
    }

    #[test]
    fn stale_reply_session_deadline_and_cross_workspace_cannot_revive_a_permit() {
        let speech = SpeechAuthority::default();
        let mut binding = None;
        let snapshot = seat();
        let who = identity(1150);
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                true
            ),
            Ok(SeatConfirmation::Live)
        );
        let old = speech.permit_for(&"a".repeat(64), &"b".repeat(64)).unwrap();
        let now = RequestStart::now();
        let late = RequestStart {
            monotonic: now.monotonic - Duration::from_secs(50),
            wall: now.wall - Duration::from_secs(50),
        };
        assert_eq!(
            confirm_speech_seat(&speech, &mut binding, &who, Some(&snapshot), late, false),
            Ok(SeatConfirmation::Blocked(SpeechLoss::Expired))
        );
        assert_eq!(old.loss(), Some(SpeechLoss::Expired));
        assert!(
            speech
                .permit_for(&"a".repeat(64), &"b".repeat(64))
                .is_none()
        );
        let short_session = identity(1001);
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &short_session,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Ok(SeatConfirmation::Blocked(SpeechLoss::Expired))
        );
        assert!(
            speech
                .permit_for(&"a".repeat(64), &"b".repeat(64))
                .is_none()
        );
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Ok(SeatConfirmation::Live)
        );
        assert!(!speech.accepts(&old));
        let newer = speech.permit_for(&"a".repeat(64), &"b".repeat(64)).unwrap();
        let mut wrong_scope = seat();
        wrong_scope.workspace = "other".into();
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &who,
                Some(&wrong_scope),
                RequestStart::now(),
                false
            ),
            Err(SpeechLoss::Unconfirmed)
        );
        assert_eq!(newer.loss(), Some(SpeechLoss::Unconfirmed));
    }
}
