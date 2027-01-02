//! A fresh managed ICE lease must reach the actual Chat constructor; a slow
//! acceptance response cannot consume the lease and then reuse its credentials.
use std::{
    future::Future,
    time::{Duration, Instant},
};
use surreal_ck_native_identity::{IceExpiry, IceServers};
use surreal_ck_peer_transport::{
    Route,
    chat::{Chat, Event},
};
use tokio::sync::mpsc::Receiver;

pub struct ManagedChatRoute {
    route: Route,
    stun: Vec<String>,
    expiry: Option<IceExpiry>,
    minimum: Duration,
}

pub(crate) const GROUP_ICE_CONNECT_MARGIN: Duration = Duration::from_secs(15);
const GROUP_ICE_REFRESH_MARGIN: Duration = Duration::from_secs(30);
const GROUP_ICE_REQUEST_COOLDOWN: Duration = Duration::from_secs(30);

/// Existing group/2 on-demand cache policy. The future is not polled during a
/// healthy grant or request cooldown; callers retain their original triggers.
/// Outer None preserves the cached configuration (client unavailable).
pub(crate) async fn refresh_group_ice<T>(
    ice: &mut Option<T>,
    requested: &mut Option<Instant>,
    expiry: impl Fn(&T) -> IceExpiry,
    fetch: impl Future<Output = Option<Option<T>>>,
) {
    if ice
        .as_ref()
        .is_some_and(|value| expiry(value).is_fresh_for(GROUP_ICE_REFRESH_MARGIN))
        || requested.is_some_and(|at| at.elapsed() < GROUP_ICE_REQUEST_COOLDOWN)
    {
        return;
    }
    *requested = Some(Instant::now());
    if let Some(next) = fetch.await {
        *ice = next;
    }
}

#[derive(Debug)]
pub(super) enum AcceptRouteError {
    Accept(String),
    AfterAccept(String),
}

impl ManagedChatRoute {
    pub fn direct(stun: Vec<String>) -> Self {
        Self {
            route: Route::Direct,
            stun,
            expiry: None,
            minimum: Duration::ZERO,
        }
    }
    pub fn relay(ice: IceServers) -> Result<Self, String> {
        Self::relay_with_margin(&ice, Duration::ZERO)
    }
    pub(crate) fn relay_with_margin(ice: &IceServers, minimum: Duration) -> Result<Self, String> {
        let expiry = ice.expiry();
        if !expiry.is_fresh_for(minimum) {
            return Err("聊天中继凭据已过期，请重新连接。".into());
        }
        for server in &ice.ice_servers {
            if let (Some(username), Some(credential)) = (&server.username, &server.credential) {
                return Ok(Self {
                    route: Route::RelayFallback {
                        urls: server.urls.clone(),
                        username: username.as_str().to_owned(),
                        credential: credential.as_str().to_owned(),
                    },
                    stun: Vec::new(),
                    expiry: Some(expiry),
                    minimum,
                });
            }
        }
        Err("会议中继不可用，请检查网络后重试。".into())
    }
    fn ensure_fresh(&self) -> Result<(), String> {
        if self
            .expiry
            .is_some_and(|expiry| !expiry.is_fresh_for(self.minimum))
        {
            return Err("聊天中继凭据已过期，连接未建立，请重新连接。".into());
        }
        Ok(())
    }
    pub(crate) async fn connect(self, initiator: bool) -> Result<(Chat, Receiver<Event>), String> {
        self.ensure_fresh()?;
        Chat::new(initiator, self.route, self.stun)
            .await
            .map_err(|error| error.to_string())
    }
    pub(super) async fn accept_then_connect<T>(
        self,
        accept: impl Future<Output = Result<T, String>>,
    ) -> Result<(T, (Chat, Receiver<Event>)), AcceptRouteError> {
        // If the grant already expired before acceptance, do not even poll
        // the pending write future. A later expiry is checked again after it.
        self.ensure_fresh()
            .map_err(|error| AcceptRouteError::Accept(format!("尚未提交接受：{error}")))?;
        let accepted = accept.await.map_err(AcceptRouteError::Accept)?;
        let chat = self
            .connect(false)
            .await
            .map_err(AcceptRouteError::AfterAccept)?;
        Ok((accepted, chat))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::{Instant, SystemTime},
    };
    fn relay(remaining_ms: u64) -> ManagedChatRoute {
        let now = Instant::now();
        let wall = SystemTime::now();
        ManagedChatRoute {
            route: Route::RelayFallback {
                urls: vec!["turn:127.0.0.1:3478".into()],
                username: "fixture".into(),
                credential: "fixture".into(),
            },
            stun: vec![],
            expiry: Some(
                IceExpiry::from_response(now, wall, wall + Duration::from_millis(remaining_ms), 3)
                    .unwrap(),
            ),
            minimum: Duration::ZERO,
        }
    }
    fn grant(ttl: u16, age: Duration) -> IceExpiry {
        let now = Instant::now();
        let wall = SystemTime::now();
        // Deliberately later absolute wall timestamp: the actual monotonic TTL
        // must be the earlier bound, including after a simulated request delay.
        IceExpiry::from_response(now - age, wall - age, wall + Duration::from_secs(600), ttl)
            .unwrap()
    }

    #[tokio::test]
    async fn group_cache_never_polls_healthy_fetch_and_preserves_existing_cooldown() {
        let count = AtomicUsize::new(0);
        let mut ice = Some(grant(90, Duration::from_secs(10)));
        let mut requested = None;
        for _ in 0..100 {
            refresh_group_ice(&mut ice, &mut requested, |v| *v, async {
                count.fetch_add(1, Ordering::SeqCst);
                Some(Some(grant(90, Duration::ZERO)))
            })
            .await;
        }
        assert_eq!(count.load(Ordering::SeqCst), 0);
        assert!(requested.is_none());
        // Earlier monotonic bound, despite a later absolute wall expiry.
        ice = Some(grant(90, Duration::from_secs(61)));
        assert!(ice.unwrap().is_fresh_for(GROUP_ICE_CONNECT_MARGIN));
        assert!(!ice.unwrap().is_fresh_for(GROUP_ICE_REFRESH_MARGIN));
        refresh_group_ice(&mut ice, &mut requested, |v| *v, async {
            count.fetch_add(1, Ordering::SeqCst);
            Some(Some(grant(90, Duration::ZERO)))
        })
        .await;
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(ice.unwrap().is_fresh_for(GROUP_ICE_REFRESH_MARGIN));
        // Existing on-demand request cooldown remains unchanged even if the
        // response is now too close to expiry or no longer usable.
        ice = Some(grant(20, Duration::from_secs(21)));
        assert!(!ice.unwrap().is_fresh_for(GROUP_ICE_CONNECT_MARGIN));
        for _ in 0..100 {
            refresh_group_ice(&mut ice, &mut requested, |v| *v, async {
                count.fetch_add(1, Ordering::SeqCst);
                Some(Some(grant(90, Duration::ZERO)))
            })
            .await;
        }
        assert_eq!(count.load(Ordering::SeqCst), 1);
        requested = Some(Instant::now() - Duration::from_secs(31));
        refresh_group_ice(&mut ice, &mut requested, |v| *v, async {
            count.fetch_add(1, Ordering::SeqCst);
            None // no configured client: preserve actual prior cache as before
        })
        .await;
        assert_eq!(count.load(Ordering::SeqCst), 2);
        assert!(ice.is_some());
        requested = Some(Instant::now() - Duration::from_secs(31));
        refresh_group_ice(&mut ice, &mut requested, |v| *v, async {
            count.fetch_add(1, Ordering::SeqCst);
            Some(None) // real request failed: discard the prior cached grant
        })
        .await;
        assert_eq!(count.load(Ordering::SeqCst), 3);
        assert!(ice.is_none());
    }

    #[tokio::test]
    async fn queued_group_relay_checks_the_fifteen_second_margin_at_actual_chat_creation() {
        let mut queued = relay(1500);
        queued.expiry = Some(grant(20, Duration::from_secs(3)));
        queued.minimum = GROUP_ICE_CONNECT_MARGIN;
        assert!(queued.ensure_fresh().is_ok());
        // The selected grant is initially usable. Wait across its minimum
        // remaining lifetime before the same constructor used by gather.
        tokio::time::sleep(Duration::from_millis(2100)).await;
        assert!(matches!(queued.connect(false).await, Err(error) if error.contains("凭据已过期")));
        let mut fresh = relay(1500);
        fresh.expiry = Some(grant(20, Duration::ZERO));
        fresh.minimum = GROUP_ICE_CONNECT_MARGIN;
        let Ok((chat, _)) = fresh.connect(false).await else {
            panic!("fresh group route did not create the real Chat");
        };
        chat.close().await.unwrap();
        let Ok((direct, _)) = ManagedChatRoute::direct(vec![]).connect(true).await else {
            panic!("unchanged direct fallback did not create the real Chat");
        };
        direct.close().await.unwrap();
    }

    #[tokio::test]
    async fn committed_accept_with_expired_route_is_not_replayed_or_used() {
        let count = AtomicUsize::new(0);
        let before_accept = relay(20);
        tokio::time::sleep(Duration::from_millis(40)).await;
        let invalid = before_accept
            .accept_then_connect(async {
                count.fetch_add(1, Ordering::SeqCst);
                Ok("must not commit")
            })
            .await;
        assert!(
            matches!(invalid, Err(AcceptRouteError::Accept(error)) if error.contains("尚未提交接受"))
        );
        assert_eq!(count.load(Ordering::SeqCst), 0);
        let old = relay(500);
        assert!(old.expiry.unwrap().is_fresh_for(Duration::ZERO));
        let result = old
            .accept_then_connect(async {
                count.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(650)).await;
                Ok("accepted")
            })
            .await;
        assert!(
            matches!(result, Err(AcceptRouteError::AfterAccept(error)) if error.contains("凭据已过期"))
        );
        assert_eq!(count.load(Ordering::SeqCst), 1);
        // A different explicit action with a currently fresh route uses the
        // actual Chat constructor; no repeat of the previous accept callback.
        let fresh = relay(1500);
        let Ok((confirmed, (chat, _))) = fresh
            .accept_then_connect(async {
                count.fetch_add(1, Ordering::SeqCst);
                Ok("new explicit action")
            })
            .await
        else {
            panic!("fresh route did not create a real peer");
        };
        assert_eq!(confirmed, "new explicit action");
        assert_eq!(count.load(Ordering::SeqCst), 2);
        chat.close().await.unwrap();
    }
}
