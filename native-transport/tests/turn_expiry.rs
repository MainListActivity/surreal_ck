//! Real, isolated TURN allocations and relay-only WebRTC frames. Never reads
//! M04_* or production configuration. TURN is the existing locked webrtc::turn.
#![cfg(target_os = "linux")]

use bytes::Bytes;
use std::{
    collections::hash_map::RandomState,
    hash::{BuildHasher, Hasher},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use surreal_ck_peer_transport::{
    media::{Event, Source},
    meeting::{
        offer_hash, Attempt, EdgeKey, JoinId, MeetingEdge, ObservedRoute, RoomId, RouteKind,
    },
    webrtc::{
        api::setting_engine::SettingEngine,
        peer_connection::peer_connection_state::RTCPeerConnectionState,
        turn::{
            self,
            auth::{generate_long_term_credentials, AuthHandler, LongTermAuthHandler},
            client::{Client, ClientConfig},
            relay::relay_static::RelayAddressGeneratorStatic,
            server::{
                config::{ConnConfig, ServerConfig},
                Server,
            },
        },
        util::vnet::net::Net,
    },
    Route,
};
use tokio::{
    net::UdpSocket,
    time::{sleep, timeout},
};

struct AuditAuth {
    inner: LongTermAuthHandler,
    accepted: AtomicUsize,
    rejected: AtomicUsize,
}
impl AuthHandler for AuditAuth {
    fn auth_handle(
        &self,
        user: &str,
        realm: &str,
        address: SocketAddr,
    ) -> Result<Vec<u8>, turn::Error> {
        assert!(address.ip().is_loopback());
        let result = self.inner.auth_handle(user, realm, address);
        if result.is_ok() {
            self.accepted.fetch_add(1, Ordering::SeqCst);
        } else {
            self.rejected.fetch_add(1, Ordering::SeqCst);
        }
        result
    }
}

async fn client(address: SocketAddr, user: &str, password: &str) -> Client {
    let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let client = Client::new(ClientConfig {
        stun_serv_addr: address.to_string(),
        turn_serv_addr: address.to_string(),
        username: user.to_owned(),
        password: password.to_owned(),
        realm: "isolated-turn-expiry".into(),
        software: String::new(),
        rto_in_ms: 100,
        conn: socket,
        vnet: None,
    })
    .await
    .unwrap();
    client.listen().await.unwrap();
    client
}

#[tokio::test]
async fn expired_turn_allocation_is_rejected_fresh_grant_connects_relay_and_delivers_frames() {
    let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let address = socket.local_addr().unwrap();
    // Random per-run test shared input; no literal deployed credential.
    let seed = format!(
        "{:016x}{:016x}",
        RandomState::new().build_hasher().finish(),
        RandomState::new().build_hasher().finish()
    );
    let auth = Arc::new(AuditAuth {
        inner: LongTermAuthHandler::new(seed.clone()),
        accepted: AtomicUsize::new(0),
        rejected: AtomicUsize::new(0),
    });
    let server = Server::new(ServerConfig {
        conn_configs: vec![ConnConfig {
            conn: socket,
            relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                relay_address: IpAddr::V4(Ipv4Addr::LOCALHOST),
                address: "127.0.0.1".to_owned(),
                net: Arc::new(Net::new(None)),
            }),
        }],
        realm: "isolated-turn-expiry".to_owned(),
        auth_handler: auth.clone(),
        channel_bind_timeout: Duration::ZERO,
        alloc_close_notify: None,
    })
    .await
    .unwrap();

    timeout(Duration::from_secs(35), async {
        let (old_user, old_password) =
            generate_long_term_credentials(&seed, Duration::from_secs(3)).unwrap();
        let first = client(address, &old_user, &old_password).await;
        let old_allocation = timeout(Duration::from_secs(2), first.allocate())
            .await
            .unwrap()
            .unwrap();
        assert!(auth.accepted.load(Ordering::SeqCst) > 0);
        drop(old_allocation);
        first.close().await.unwrap();
        // Wait only until the test issuer's *actual* signed second has elapsed.
        let expires = UNIX_EPOCH + Duration::from_secs(old_user.parse().unwrap());
        let wait = expires
            .duration_since(SystemTime::now())
            .unwrap_or_default();
        sleep(wait + Duration::from_millis(150)).await;
        assert!(SystemTime::now() > expires);

        // A new socket (as on reconnect) cannot allocate with the old grant.
        let rejected_before = auth.rejected.load(Ordering::SeqCst);
        let stale = client(address, &old_user, &old_password).await;
        let denied = timeout(Duration::from_secs(3), stale.allocate()).await;
        assert!(
            matches!(denied, Ok(Err(_))),
            "expected rejected TURN allocation, not an unchecked timeout"
        );
        assert!(auth.rejected.load(Ordering::SeqCst) > rejected_before);
        stale.close().await.unwrap();

        // A fresh time-windowed grant establishes the real relay-only path.
        let (username, credential) =
            generate_long_term_credentials(&seed, Duration::from_secs(90)).unwrap();
        assert_ne!(username, old_user);
        let route = Route::RelayFallback {
            urls: vec![format!("turn:{address}?transport=udp")],
            username,
            credential,
        };
        let (a, b) = (JoinId::new("a").unwrap(), JoinId::new("b").unwrap());
        let attempt = Attempt {
            edge: EdgeKey::new(RoomId::new("room").unwrap(), a.clone(), b.clone()).unwrap(),
            attempt_no: 2,
            nonce: [0; 16],
            route: RouteKind::Relay,
            expires_at: Instant::now() + Duration::from_secs(35),
        };
        let mut settings = SettingEngine::default();
        settings.set_include_loopback_candidate(true);
        let mut first =
            MeetingEdge::new(attempt.clone(), a, route.clone(), vec![], settings.clone())
                .await
                .unwrap();
        let mut second = MeetingEdge::new(attempt, b, route, vec![], settings)
            .await
            .unwrap();
        let mut first_events = first.take_events().unwrap();
        let mut second_events = second.take_events().unwrap();
        let offer = first.offer().await.unwrap();
        let hash = offer_hash(&offer);
        let answer = second.answer(offer.clone()).await.unwrap();
        for description in [&offer, &answer] {
            let candidates: Vec<_> = description
                .sdp
                .lines()
                .filter(|line| line.starts_with("a=candidate:"))
                .collect();
            assert!(!candidates.is_empty());
            assert!(candidates.iter().all(|line| line.contains(" typ relay")));
        }
        first.accept_answer(answer, hash).await.unwrap();
        timeout(Duration::from_secs(15), async {
            let packet = Bytes::from_static(include_bytes!("fixtures/test.opus.packet"));
            for edge in [&first, &second] {
                while edge.connection_state() != RTCPeerConnectionState::Connected {
                    sleep(Duration::from_millis(10)).await;
                }
                assert_eq!(edge.stats().await.route, ObservedRoute::Relay);
                edge.media().set_enabled(Source::Microphone, true);
                edge.media()
                    .send(
                        Source::Microphone,
                        packet.clone(),
                        Duration::from_millis(20),
                    )
                    .await
                    .unwrap();
            }
            for received in [&mut first_events, &mut second_events] {
                loop {
                    match received.recv().await {
                        Some(Event::Frame {
                            source: Source::Microphone,
                            data,
                            ..
                        }) => {
                            assert_eq!(data, packet);
                            break;
                        }
                        Some(_) => {}
                        None => panic!("relay media closed before frame"),
                    }
                }
            }
        })
        .await
        .expect("fresh grant did not establish two-way relay media");
        first.close().await.unwrap();
        second.close().await.unwrap();
    })
    .await
    .expect("isolated TURN expiry test exceeded its bound");
    server.close().await.unwrap();
}
