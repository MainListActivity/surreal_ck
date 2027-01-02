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
    } else if establishing && let (Ok(outcome), Some(seat)) = (&check, binding.as_ref()) {
        speech.remember_entry_microphone(
            &seat.room,
            &seat.join,
            match outcome {
                SeatConfirmation::Live => Ok(()),
                SeatConfirmation::Blocked(reason) => Err(*reason),
            },
        );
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
    fn original_blocked_entry_stays_blocked_even_after_the_same_seat_recovers() {
        let speech = SpeechAuthority::default();
        let mut binding = None;
        let snapshot = seat();
        let now = RequestStart::now();
        let late = RequestStart {
            monotonic: now.monotonic - Duration::from_secs(50),
            wall: now.wall - Duration::from_secs(50),
        };
        let room = snapshot.room.id.as_str();
        let join = snapshot.local_join.as_deref().unwrap();
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &identity(1150),
                Some(&snapshot),
                late,
                true
            ),
            Ok(SeatConfirmation::Blocked(SpeechLoss::Expired))
        );
        assert_eq!(
            confirm_speech_seat(
                &speech,
                &mut binding,
                &identity(1150),
                Some(&snapshot),
                RequestStart::now(),
                false
            ),
            Ok(SeatConfirmation::Live)
        );
        assert!(matches!(
            speech.take_entry_microphone(room, join),
            Err(SpeechLoss::Expired)
        ));
        assert!(matches!(
            speech.take_entry_microphone(room, join),
            Err(SpeechLoss::Unconfirmed)
        ));
        assert!(speech.accepts(&speech.permit_for(room, join).unwrap()));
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
    #[cfg(feature = "experimental-enterprise-meeting")]
    mod entry_ui {
        use super::*;
        use crate::{
            meeting_actor::{Bridge, speech_notice},
            ui::meeting::*,
        };
        use nsh_core::prelude::*;
        use nsh_engine::{EngineConfig, Root};
        use nsh_testing::Headless;
        use std::{cell::RefCell, rc::Rc};

        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum Case {
            InitiallyBlocked,
            SilentExpiry,
            Healthy,
        }

        fn fixture(case: Case) -> impl IntoElement {
            let bridge = Bridge::new();
            bridge.set_isolated_ui_test_generation(1);
            bridge
                .shared
                .running
                .store(true, std::sync::atomic::Ordering::SeqCst);
            let state = bridge.state();
            assert!(bridge.apply(1, MeetingUpdate::LocalMember("user:a".into())));
            assert!(bridge.apply(1, MeetingUpdate::Capability(Capability::Available)));
            let entry = EntryContext {
                scope: signal(Some(MeetingUiScope {
                    identity_epoch: 1,
                    actor_generation: 1,
                    workspace: "ws".into(),
                    member_id: "user:a".into(),
                })),
                prejoin: signal(None),
                pending: signal(None),
                room_receipt: signal(None),
                invites_ready: signal(true),
                marker: false,
            };
            let authority = bridge.shared.speech.lock().unwrap().clone();
            let seat_binding = Rc::new(RefCell::new(None));
            let entries = signal(0u32);
            let entry_grants = signal(0u32);
            let explicit_grants = signal(0u32);
            let page_bridge = bridge.clone();
            let page_authority = authority.clone();
            let dispatch = bridge.scoped_sender(entry.scope);
            let page = meeting_page_in_shell(
                state,
                move |command| {
                    let accepted = dispatch(command.clone());
                    if !accepted {
                        return false;
                    }
                    let queued = page_bridge
                        .shared
                        .commands
                        .try_recv()
                        .expect("the real bridge queued the UI command");
                    assert_eq!(queued.command, command);
                    match command {
                        MeetingCommand::Create => {}
                        MeetingCommand::StartEntryMicrophone
                        | MeetingCommand::SetDevice {
                            source: Source::Mic,
                            on: true,
                        } => {
                            let initial = command == MeetingCommand::StartEntryMicrophone;
                            let live = queued
                                .speech
                                .as_ref()
                                .is_some_and(|permit| page_authority.accepts(permit));
                            if initial {
                                entries.set(entries.get_untracked() + 1);
                                if live {
                                    entry_grants.set(entry_grants.get_untracked() + 1);
                                }
                            } else if live {
                                explicit_grants.set(explicit_grants.get_untracked() + 1);
                            }
                            if live {
                                assert_eq!(state.get().device(Source::Mic), DeviceState::Starting);
                                // Synthetic device receipt: the real queue/permit is
                                // under test, never physical microphone capture.
                                assert!(page_bridge.apply(
                                    1,
                                    MeetingUpdate::Device {
                                        source: Source::Mic,
                                        state: DeviceState::On
                                    }
                                ));
                            } else {
                                assert!(initial);
                                assert_eq!(
                                    state.get().device(Source::Mic),
                                    DeviceState::Off,
                                    "no false Starting for an already refused entry grant"
                                );
                                let loss = queued.entry_failure.expect("actual first entry loss");
                                assert_eq!(loss, SpeechLoss::Expired);
                                let room_id = state.get().room.unwrap().room_id;
                                assert!(page_bridge.apply(
                                    1,
                                    MeetingUpdate::SpeechBlocked {
                                        reason: speech_notice(loss).unwrap(),
                                        room_id
                                    }
                                ));
                                assert!(page_bridge.apply(
                                    1,
                                    MeetingUpdate::Device {
                                        source: Source::Mic,
                                        state: DeviceState::Off
                                    }
                                ));
                            }
                        }
                        _ => panic!("unexpected actual UI command: {command:?}"),
                    }
                    true
                },
                Rc::new(placeholder_video),
                signal(false),
                entry,
                || true,
                || {},
            );
            let deliver = move || {
                assert!(
                    entry
                        .pending
                        .get_untracked()
                        .as_ref()
                        .is_some_and(|pending| pending.microphone)
                );
                assert!(state.get().room.is_none());
                let mut snapshot = seat();
                let mut binding = seat_binding.borrow_mut();
                let mut request = RequestStart::now();
                if case == Case::InitiallyBlocked {
                    request.monotonic -= Duration::from_secs(50);
                    request.wall -= Duration::from_secs(50);
                } else if case == Case::SilentExpiry {
                    snapshot.members[0].lease_expires_unix = 1002;
                }
                let initial = confirm_speech_seat(
                    &authority,
                    &mut binding,
                    &identity(1150),
                    Some(&snapshot),
                    request,
                    true,
                )
                .unwrap();
                let room = snapshot.room.id.as_str();
                let join = snapshot.local_join.as_deref().unwrap();
                let old = authority.permit_for(room, join);
                match case {
                    Case::InitiallyBlocked => {
                        assert_eq!(initial, SeatConfirmation::Blocked(SpeechLoss::Expired));
                        assert!(old.is_none());
                    }
                    Case::SilentExpiry => {
                        assert_eq!(initial, SeatConfirmation::Live);
                        let old = old.as_ref().unwrap();
                        assert!(authority.accepts(old));
                        let end = Instant::now() + Duration::from_secs(3);
                        // Observe the actual original grant's expiry, not an
                        // arbitrary sleep selected to make a race pass.
                        while old.loss().is_none() && Instant::now() < end {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                        assert_eq!(old.loss(), Some(SpeechLoss::Expired));
                    }
                    Case::Healthy => {
                        assert_eq!(initial, SeatConfirmation::Live);
                        assert!(authority.accepts(old.as_ref().unwrap()));
                    }
                }
                snapshot.members[0].lease_expires_unix = 1046;
                // The same live grant may safely renew; both loss cases instead
                // receive a different valid permit before the delayed UI entry.
                assert_eq!(
                    confirm_speech_seat(
                        &authority,
                        &mut binding,
                        &identity(1150),
                        Some(&snapshot),
                        RequestStart::now(),
                        false
                    ),
                    Ok(SeatConfirmation::Live)
                );
                assert!(authority.accepts(&authority.permit_for(room, join).unwrap()));
                if let Some(old) = old {
                    assert_eq!(authority.accepts(&old), case == Case::Healthy);
                }
                let snapshot = RoomSnapshot {
                    room_id: room.into(),
                    room_code: snapshot.room.code.clone(),
                    version: 1,
                    state: RoomState::Active,
                    host: "user:a".into(),
                    local_join_id: Some(join.into()),
                    members: vec![MemberView {
                        member_id: "user:a".into(),
                        display_name: "我".into(),
                        join_id: join.into(),
                        is_host: true,
                        is_local: true,
                        mic: DeviceState::Off,
                        camera: DeviceState::Off,
                        sharing: false,
                        edge: EdgeStatus::Unknown,
                    }],
                };
                if case == Case::InitiallyBlocked {
                    assert!(bridge.apply(
                        1,
                        MeetingUpdate::SpeechBlocked {
                            reason: SpeechNotice::Expired,
                            room_id: snapshot.room_id.clone()
                        }
                    ));
                }
                // Original actor event ordering, including the originating
                // generation's real room receipt. A healthy recovery does not
                // fabricate a new user click or a separate initial entry.
                assert!(bridge.apply(1, MeetingUpdate::Snapshot(snapshot.clone())));
                entry
                    .room_receipt
                    .set(RoomReceipt::from_snapshot(1, 1, &snapshot, &state.get()));
                let mut renewed = snapshot;
                renewed.version += 1;
                assert!(bridge.apply(1, MeetingUpdate::Snapshot(renewed.clone())));
                entry
                    .room_receipt
                    .set(RoomReceipt::from_snapshot(1, 1, &renewed, &state.get()));
            };
            view()
                .child(crate::ui::action(
                    "fixture-deliver-entry",
                    || false,
                    deliver,
                ))
                .child(text(move || {
                    format!(
                        "fixture entry {} grant {} explicit {}",
                        entries.get(),
                        entry_grants.get(),
                        explicit_grants.get()
                    )
                }))
                .child(page)
        }

        #[component]
        fn Blocked() -> impl IntoElement {
            fixture(Case::InitiallyBlocked)
        }
        #[component]
        fn Expired() -> impl IntoElement {
            fixture(Case::SilentExpiry)
        }
        #[component]
        fn Healthy() -> impl IntoElement {
            fixture(Case::Healthy)
        }

        fn check(root: Root, case: Case) -> Result<(), String> {
            let mut app = Headless::start(EngineConfig::new(root)).map_err(|e| e.to_string())?;
            app.set_viewport(Size::new(px(1400.), px(1200.)))?;
            app.press("立即开会")?;
            app.press("切换入会时的麦克风状态")?;
            app.press("确认入会")?;
            app.wait_for("fixture entry 0 grant 0 explicit 0")?;
            app.press("fixture-deliver-entry")?;
            if case == Case::Healthy {
                app.wait_for("fixture entry 1 grant 1 explicit 0")?;
                app.wait_for("麦克风 · 已开启")?;
            } else {
                app.wait_for("fixture entry 1 grant 0 explicit 0")?;
                let (zh, en) = SpeechNotice::Expired.messages();
                app.wait_for(zh)?;
                app.wait_for(en)?;
                app.wait_for("麦克风 · 已关闭")?;
                app.press("麦克风 · 已关闭")?;
                app.wait_for("fixture entry 1 grant 0 explicit 1")?;
                app.wait_for("麦克风 · 已开启")?;
                assert!(!app.shows(zh));
                assert!(!app.shows(en));
            }
            Ok(())
        }

        #[test]
        fn delayed_prejoin_blocked_then_recovered_requires_explicit_microphone_click()
        -> Result<(), String> {
            check(Root::of::<Blocked>(), Case::InitiallyBlocked)
        }
        #[test]
        fn delayed_prejoin_silent_expiry_then_recovered_requires_explicit_microphone_click()
        -> Result<(), String> {
            check(Root::of::<Expired>(), Case::SilentExpiry)
        }
        #[test]
        fn healthy_prejoin_selection_and_same_grant_renewal_still_open_once() -> Result<(), String>
        {
            check(Root::of::<Healthy>(), Case::Healthy)
        }
    }
}
