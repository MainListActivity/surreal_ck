//! Optional 128 extension. Preserve the exact v1 wire types and use the same
//! authenticated workspace socket, bounded RPC and short-lived seat proof.
use super::*;

const PROBE: &str = "RETURN fn::group_control_reinvite_capability();";
const FUNCTION: &str = "fn::group_control_reinvite_capability";

fn probe_result(value: Value) -> Result<Capability> {
    let v = statement(&value)?;
    if v.get("status").and_then(Value::as_str) == Some("OK") {
        return if v.get("result").and_then(Value::as_str) == Some("group_control_reinvite_v1") {
            Ok(Capability::Supported)
        } else {
            Err(Error::Binding)
        };
    }
    if missing_function(v, FUNCTION) {
        Ok(Capability::Unsupported)
    } else {
        Err(failure(v))
    }
}

pub fn valid_generation(value: &str) -> bool {
    value.is_empty() || valid_id(value)
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutgoingV2 {
    pub member: String,
    pub state: State,
    pub invite_generation: String,
    pub invite_expires_unix: Option<u64>,
    pub previously_rejected: bool,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ViewV2 {
    pub group: Group,
    pub revision: u64,
    pub joined: Vec<Seat>,
    pub own_state: State,
    pub outgoing: Option<Vec<OutgoingV2>>,
}
impl ViewV2 {
    pub fn legacy(&self) -> View {
        View {
            group: self.group.clone(),
            revision: self.revision,
            joined: self.joined.clone(),
            own_state: self.own_state,
            outgoing: self.outgoing.as_ref().map(|v| {
                v.iter()
                    .map(|r| Outgoing {
                        member: r.member.clone(),
                        state: r.state,
                    })
                    .collect()
            }),
        }
    }
    fn validate(&self, actor: &str) -> Result<()> {
        self.legacy().validate(actor)?;
        if self.outgoing.iter().flatten().any(|r| {
            !valid_generation(&r.invite_generation)
                // 127 group_control_live selects only accepted members;
                // 128 derives both joined and outgoing from the same room.
                || (r.state != State::Accepted && self.joined.iter().any(|seat|seat.member==r.member))
                || (r.state == State::Rejected && !r.previously_rejected)
                || match r.state {
                    State::Accepted | State::Unavailable => r.invite_expires_unix.is_some(),
                    State::Pending | State::Rejected | State::Revoked | State::Expired => {
                        !r.invite_expires_unix.is_some_and(|v| v > 0)
                    }
                    State::Left => true,
                }
        }) {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub fn outgoing(&self, member: &str) -> Option<&OutgoingV2> {
        self.outgoing.as_ref()?.iter().find(|r| r.member == member)
    }
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InviteV2 {
    pub group: Group,
    pub expires_unix: u64,
    pub invite_generation: String,
}
#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum GroupStatusV2 {
    View(ViewV2),
    Unavailable(Unavailable),
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncV2 {
    pub workspace: String,
    pub presence: Vec<Presence>,
    pub invites: Vec<InviteV2>,
    pub groups: Vec<GroupStatusV2>,
    pub server_unix: u64,
}
impl SyncV2 {
    pub fn legacy(&self) -> Sync {
        Sync {
            workspace: self.workspace.clone(),
            presence: self.presence.clone(),
            server_unix: self.server_unix,
            invites: self
                .invites
                .iter()
                .map(|i| Invite {
                    group: i.group.clone(),
                    expires_unix: i.expires_unix,
                })
                .collect(),
            groups: self
                .groups
                .iter()
                .map(|g| match g {
                    GroupStatusV2::View(v) => GroupStatus::View(v.legacy()),
                    GroupStatusV2::Unavailable(u) => GroupStatus::Unavailable(u.clone()),
                })
                .collect(),
        }
    }
    fn validate(
        &self,
        db: &str,
        actor: &str,
        members: &[String],
        rooms: &[(&str, &Proof)],
    ) -> Result<()> {
        validate_sync(&self.legacy(), db, actor, members, rooms)?;
        if self
            .invites
            .iter()
            .any(|i| !valid_generation(&i.invite_generation))
        {
            return Err(Error::Binding);
        }
        for g in &self.groups {
            if let GroupStatusV2::View(v) = g {
                v.validate(actor)?;
                // Deadlines are real database instants, not computed from local wall time.
                for r in v.outgoing.iter().flatten() {
                    if let Some(until) = r.invite_expires_unix {
                        if until > self.server_unix.saturating_add(120)
                            || (r.state == State::Expired && until > self.server_unix)
                        {
                            return Err(Error::Binding);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

impl Connection {
    pub async fn reinvite_capability(&mut self) -> Result<Capability> {
        self.reinvite_supported = false;
        if !self.supported {
            return Err(Error::Unavailable);
        }
        let result = probe_result(self.query(PROBE, json!({}), false).await?)?;
        self.reinvite_supported = result == Capability::Supported;
        Ok(result)
    }
    async fn call_v2<T: serde::de::DeserializeOwned>(
        &mut self,
        op: &'static str,
        input: Value,
    ) -> Result<T> {
        if !self.reinvite_supported {
            return Err(Error::Unavailable);
        }
        self.call(op, input, true).await
    }
    pub async fn sync_v2(
        &mut self,
        members: &[String],
        rooms: &[(&str, &Proof)],
    ) -> Result<(SyncV2, Clock)> {
        if members.len() > 100
            || rooms.len() > 8
            || !unique(members.iter().map(String::as_str))
            || members.iter().any(|m| !valid_key(m))
            || !unique(rooms.iter().map(|r| r.0))
            || rooms.iter().any(|r| !valid_id(r.0))
        {
            return Err(Error::Binding);
        }
        let groups = rooms
            .iter()
            .map(|r| json!({"room":r.0,"proof":r.1.expose()}))
            .collect::<Vec<_>>();
        let started = Instant::now();
        let value: SyncV2 = self
            .call_v2("sync_v2", json!({"members":members,"groups":groups}))
            .await?;
        value.validate(self.database(), self.actor(), members, rooms)?;
        let clock = Clock {
            started,
            server_unix: value.server_unix,
        };
        Ok((value, clock))
    }
    pub async fn reinvite(
        &mut self,
        group: &Group,
        proof: &Proof,
        request: Reinvite<'_>,
    ) -> Result<ViewV2> {
        group.validate(self.actor())?;
        if group.creator != self.actor()
            || request.member == self.actor()
            || !group.roster.iter().any(|m| m == request.member)
            || !valid_generation(request.expected)
            || !valid_id(request.nonce)
        {
            return Err(Error::Binding);
        }
        let v:ViewV2=self.call_v2("reinvite",json!({"room":group.id,"proof":proof.expose(),"recipient":request.member,"expected_invitation":request.expected,"nonce":request.nonce,"acknowledge_rejection":request.acknowledge_rejection})).await?;
        v.validate(self.actor())?;
        if v.group != *group
            || v.outgoing(request.member).is_none_or(|r| {
                r.invite_generation.is_empty() || r.invite_generation == request.expected
            })
        {
            return Err(Error::Binding);
        }
        Ok(v)
    }
    pub async fn join_v2(
        &mut self,
        group: &Group,
        proof: &Proof,
        generation: &str,
    ) -> Result<View> {
        group.validate(self.actor())?;
        if !valid_generation(generation) || group.creator == self.actor() {
            return Err(Error::Binding);
        }
        let v:ViewV2=self.call_v2("join_v2",json!({"room":group.id,"proof":proof.expose(),"previous_epoch":"","invite_generation":generation})).await?;
        v.validate(self.actor())?;
        if v.group != *group {
            return Err(Error::Binding);
        }
        Ok(v.legacy())
    }
    pub async fn reject_v2(&mut self, room: &str, proof: &Proof, generation: &str) -> Result<()> {
        if !valid_id(room) || !valid_generation(generation) {
            return Err(Error::Binding);
        }
        let v: Value = self
            .call_v2(
                "reject_v2",
                json!({"room":room,"proof":proof.expose(),"invite_generation":generation}),
            )
            .await?;
        if v != json!({"status":"rejected","room":room,"invite_generation":generation}) {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub async fn revoke_v2(
        &mut self,
        group: &Group,
        proof: &Proof,
        member: &str,
        generation: &str,
    ) -> Result<ViewV2> {
        group.validate(self.actor())?;
        if group.creator != self.actor()
            || member == self.actor()
            || !group.roster.iter().any(|m| m == member)
            || !valid_generation(generation)
        {
            return Err(Error::Binding);
        }
        let v:ViewV2=self.call_v2("revoke_v2",json!({"room":group.id,"proof":proof.expose(),"recipient":member,"invite_generation":generation})).await?;
        v.validate(self.actor())?;
        if v.group != *group
            || v.outgoing(member)
                .is_none_or(|r| r.state != State::Revoked || r.invite_generation != generation)
        {
            return Err(Error::Binding);
        }
        Ok(v)
    }
}
pub struct Reinvite<'a> {
    pub member: &'a str,
    pub expected: &'a str,
    pub nonce: &'a str,
    pub acknowledge_rejection: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_capability_and_generation_are_strict() {
        let missing = |name: &str| json!([{"status":"ERR","kind":"NotFound","details":{"kind":"Function","details":{"name":name}}}]);
        assert_eq!(probe_result(missing(FUNCTION)), Ok(Capability::Unsupported));
        assert!(probe_result(missing("fn::group_control_capability")).is_err());
        for bad in [
            json!([{"status":"ERR","kind":"NotAllowed"}]),
            json!([{"status":"ERR","result":"group:read_only"}]),
            json!([{"status":"OK","result":"group_control_v1"}]),
            json!([{"status":"OK","result":null}]),
        ] {
            assert!(probe_result(bad).is_err());
        }
        assert_eq!(
            probe_result(json!([{"status":"OK","result":"group_control_reinvite_v1"}])),
            Ok(Capability::Supported)
        );
        assert!(
            valid_generation("")
                && valid_generation(&"a".repeat(64))
                && !valid_generation("unknown")
        );
        assert_eq!(
            failure(&json!({"result":"group:rejection_ack_required"})),
            Error::RejectionAckRequired
        );
    }

    #[test]
    fn inconsistent_joined_and_outgoing_state_is_not_invitation_authority() {
        let raw = json!({
          "group":{"id":"a".repeat(64),"name":"Synthetic","creator":"a","roster":["a","b","c"]},
          "revision":2,"joined":[{"member":"a","epoch":"1".repeat(64),"lease_expires_unix":300},{"member":"b","epoch":"2".repeat(64),"lease_expires_unix":300}],
          "own_state":"accepted","outgoing":[
            {"member":"b","state":"accepted","invite_generation":"","previously_rejected":false},
            {"member":"c","state":"expired","invite_generation":"3".repeat(64),"invite_expires_unix":100,"previously_rejected":false}
          ]
        });
        let valid: ViewV2 = decode(raw.clone()).unwrap();
        assert_eq!(valid.validate("a"), Ok(()));
        for state in ["unavailable", "pending", "rejected", "expired", "revoked"] {
            let mut bad = raw.clone();
            bad["outgoing"][0]["state"] = json!(state);
            bad["outgoing"][0]["previously_rejected"] = json!(state == "rejected");
            if state != "unavailable" {
                bad["outgoing"][0]["invite_expires_unix"] = json!(250);
            }
            let typed: ViewV2 = decode(bad).unwrap();
            assert_eq!(typed.validate("a"), Err(Error::Binding));
        }
        // Accepted but currently disconnected is a legitimate view; not a
        // new invitation, even without an active seat.
        let mut offline = raw;
        offline["joined"].as_array_mut().unwrap().pop();
        let typed: ViewV2 = decode(offline).unwrap();
        assert_eq!(typed.validate("a"), Ok(()));
    }
    #[tokio::test]
    async fn actual_128_probe_denial_and_timeout_never_enable_mutation() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let served = tokio::spawn(async move {
            for mode in [0, 1] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_async(stream).await.unwrap();
                let original: Value = serde_json::from_str(
                    &socket.next().await.unwrap().unwrap().into_text().unwrap(),
                )
                .unwrap();
                assert_eq!(original["params"][0], CAPABILITY);
                socket.send(Message::Text(json!({"id":original["id"],"result":[{"status":"OK","result":"group_control_v1"}]}).to_string().into())).await.unwrap();
                let probe: Value = serde_json::from_str(
                    &socket.next().await.unwrap().unwrap().into_text().unwrap(),
                )
                .unwrap();
                assert_eq!(probe["params"][0], PROBE);
                if mode == 0 {
                    socket.send(Message::Text(json!({"id":probe["id"],"error":{"code":-32002,"kind":"NotAllowed","message":"local fixture denied"}}).to_string().into())).await.unwrap();
                    // Verify no fallback mutation is sent by the 128 adapter.
                    assert!(
                        tokio::time::timeout(Duration::from_millis(100), socket.next())
                            .await
                            .is_err()
                    );
                } else {
                    tokio::time::sleep(Duration::from_secs(16)).await;
                }
            }
        });
        let now = crate::auth::unix_now().unwrap();
        let identity = Arc::new(Session {
            origin: crate::IdentityConfig::new(
                "https://id.example.test/t/ck",
                "https://app.example.test",
                "fixture-client",
                "https://auth.example.test",
                "http://127.0.0.1:43123/auth/callback",
            )
            .unwrap(),
            access_token: Zeroizing::new(String::new()),
            subject: "local-fixture".into(),
            expires_at: now + 120,
            token_expires_at: now + 120,
            database: Some("ws_fixture".into()),
            access: Some("participant".into()),
            roles: Vec::new(),
            jwks_uri: url::Url::parse("https://id.example.test/t/ck/jwks.json").unwrap(),
        });
        for timed in [false, true] {
            let (socket, _) = connect_async(format!("ws://{addr}/rpc")).await.unwrap();
            let mut conn = Connection {
                socket,
                session: identity.clone(),
                database: "ws_fixture".into(),
                actor: "a".into(),
                request_id: 2,
                closed: false,
                supported: false,
                reinvite_supported: false,
            };
            assert_eq!(conn.capability().await.unwrap(), Capability::Supported);
            let start = Instant::now();
            assert_eq!(
                conn.reinvite_capability().await,
                Err(if timed { Error::Closed } else { Error::Denied })
            );
            if timed {
                assert!(start.elapsed() >= Duration::from_secs(15));
                assert_eq!(conn.ensure_current(), Err(Error::Closed));
            }
            assert!(!conn.reinvite_supported);
            assert!(matches!(
                conn.sync_v2(&["a".into()], &[]).await,
                Err(Error::Unavailable)
            ));
            if !timed {
                tokio::time::sleep(Duration::from_millis(125)).await;
            }
        }
        served.await.unwrap();
    }
    #[tokio::test]
    async fn one_socket_optional_refresh_keeps_original_capability_after_missing_and_denied() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            let mut count = 0;
            for (query, response) in [
                (
                    CAPABILITY,
                    json!({"result":[{"status":"OK","result":"group_control_v1"}]}),
                ),
                (
                    PROBE,
                    json!({"result":[{"status":"ERR","kind":"NotFound","details":{"kind":"Function","details":{"name":FUNCTION}}}]}),
                ),
                (
                    PROBE,
                    json!({"result":[{"status":"OK","result":"group_control_reinvite_v1"}]}),
                ),
                (
                    PROBE,
                    json!({"error":{"code":-32002,"kind":"NotAllowed","message":"synthetic optional probe denied"}}),
                ),
                (
                    CALL,
                    json!({"result":[{"status":"OK","result":{"workspace":"ws_fixture","presence":[{"member":"a","online":true}],"invites":[],"groups":[],"server_unix":200}}]}),
                ),
            ] {
                let q: Value =
                    serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap())
                        .unwrap();
                assert_eq!(q["params"][0], query);
                if query == CALL {
                    assert_eq!(q["params"][1]["op"], "sync");
                }
                count += 1;
                let mut out = response;
                out["id"] = q["id"].clone();
                ws.send(Message::Text(out.to_string().into()))
                    .await
                    .unwrap();
            }
            assert!(tokio::time::timeout(Duration::from_millis(100), ws.next())
                .await
                .is_err());
            assert!(
                tokio::time::timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err()
            );
            count
        });
        let now = crate::auth::unix_now().unwrap();
        let session = Arc::new(Session {
            origin: crate::IdentityConfig::new(
                "https://id.example.test/t/ck",
                "https://app.example.test",
                "fixture-client",
                "https://auth.example.test",
                "http://127.0.0.1:43123/auth/callback",
            )
            .unwrap(),
            access_token: Zeroizing::new(String::new()),
            subject: "local-fixture".into(),
            expires_at: now + 120,
            token_expires_at: now + 120,
            database: Some("ws_fixture".into()),
            access: Some("participant".into()),
            roles: Vec::new(),
            jwks_uri: url::Url::parse("https://id.example.test/t/ck/jwks.json").unwrap(),
        });
        let (socket, _) = connect_async(format!("ws://{addr}/rpc")).await.unwrap();
        let mut c = Connection {
            socket,
            session,
            database: "ws_fixture".into(),
            actor: "a".into(),
            request_id: 2,
            closed: false,
            supported: false,
            reinvite_supported: false,
        };
        assert_eq!(c.capability().await.unwrap(), Capability::Supported);
        assert_eq!(
            c.reinvite_capability().await.unwrap(),
            Capability::Unsupported
        );
        assert_eq!(c.ensure_current(), Ok(()));
        assert!(c.supported && !c.reinvite_supported);
        assert_eq!(
            c.reinvite_capability().await.unwrap(),
            Capability::Supported
        );
        assert!(c.supported && c.reinvite_supported);
        assert_eq!(c.reinvite_capability().await, Err(Error::Denied));
        assert_eq!(c.ensure_current(), Ok(()));
        assert!(c.supported && !c.reinvite_supported);
        assert!(matches!(
            c.sync_v2(&["a".into()], &[]).await,
            Err(Error::Unavailable)
        ));
        let (old, _) = c.sync(&["a".into()], &[]).await.unwrap();
        assert!(old.presence[0].online);
        assert_eq!(server.await.unwrap(), 5);
    }
}
