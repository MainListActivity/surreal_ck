use crate::{transport::endpoint, IdentityClient, IdentityError, Result, Session};
use serde::Deserialize;
use std::{
    fmt,
    time::{Duration, Instant, SystemTime},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use zeroize::Zeroizing;

#[derive(Clone)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: Option<Zeroizing<String>>,
    pub credential: Option<Zeroizing<String>>,
}

impl fmt::Debug for IceServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("IceServer([REDACTED])")
    }
}

#[derive(Clone, Copy, Debug)]
pub struct IceExpiry {
    expires_at: SystemTime,
    valid_until: Instant,
}
impl IceExpiry {
    /// Anchor the grant to the request start, charging the full response delay
    /// and retaining the earlier of the two server lifetime bounds.
    pub fn from_response(
        started: Instant,
        started_wall: SystemTime,
        expires_at: SystemTime,
        ttl_seconds: u16,
    ) -> Result<Self> {
        if !(1..=900).contains(&ttl_seconds) {
            return Err(IdentityError::Response);
        }
        let remaining = expires_at
            .duration_since(started_wall)
            .map_err(|_| IdentityError::Response)?
            .min(Duration::from_secs(u64::from(ttl_seconds)));
        let valid_until = started
            .checked_add(remaining)
            .ok_or(IdentityError::Response)?;
        Ok(Self {
            expires_at,
            valid_until,
        })
    }
    pub fn is_fresh_for(&self, margin: Duration) -> bool {
        self.fresh_at(margin, Instant::now(), SystemTime::now())
    }
    fn fresh_at(&self, margin: Duration, monotonic: Instant, wall: SystemTime) -> bool {
        self.valid_until
            .checked_duration_since(monotonic)
            .is_some_and(|d| d > margin)
            && self
                .expires_at
                .duration_since(wall)
                .is_ok_and(|d| d > margin)
    }
}

#[derive(Clone, Debug)]
pub struct IceServers {
    pub ice_servers: Vec<IceServer>,
    pub expires_at: SystemTime,
    // Immutable lifetime survives route selection and a delayed accept reply.
    expiry: IceExpiry,
}
impl IceServers {
    pub fn expiry(&self) -> IceExpiry {
        self.expiry
    }
    pub fn is_fresh_for(&self, margin: Duration) -> bool {
        self.expiry.is_fresh_for(margin)
    }
    #[cfg(test)]
    fn fresh_at(&self, margin: Duration, monotonic: Instant, wall: SystemTime) -> bool {
        self.expiry.fresh_at(margin, monotonic, wall)
    }
}

#[derive(Deserialize)]
struct WireServer {
    urls: Vec<String>,
    username: Option<String>,
    credential: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireConfig {
    ice_servers: Vec<WireServer>,
    ttl_seconds: u16,
    expires_at: String,
}

fn parse(body: &[u8], started: Instant, started_wall: SystemTime) -> Result<IceServers> {
    let wire: WireConfig = serde_json::from_slice(body).map_err(|_| IdentityError::Response)?;
    if !(1..=900).contains(&wire.ttl_seconds) || wire.ice_servers.is_empty() {
        return Err(IdentityError::Response);
    }
    let expires_at: SystemTime = OffsetDateTime::parse(&wire.expires_at, &Rfc3339)
        .map_err(|_| IdentityError::Response)?
        .into();
    let expiry = IceExpiry::from_response(started, started_wall, expires_at, wire.ttl_seconds)?;
    let mut ice_servers = Vec::with_capacity(wire.ice_servers.len());
    for server in wire.ice_servers {
        let username = server.username.map(Zeroizing::new);
        let credential = server.credential.map(Zeroizing::new);
        let prefixes: &[_] = match (&username, &credential) {
            (None, None) => &["stun:"],
            (Some(user), Some(password)) if !user.is_empty() && !password.is_empty() => {
                &["turn:", "turns:"]
            }
            _ => return Err(IdentityError::Response),
        };
        if server.urls.is_empty()
            || server.urls.iter().any(|url| {
                url.chars().any(|c| c.is_whitespace() || c.is_control())
                    || !prefixes.iter().any(|prefix| {
                        url.strip_prefix(prefix)
                            .is_some_and(|host| !host.is_empty())
                    })
            })
        {
            return Err(IdentityError::Response);
        }
        ice_servers.push(IceServer {
            urls: server.urls,
            username,
            credential,
        });
    }
    let parsed = IceServers {
        ice_servers,
        expires_at,
        expiry,
    };
    if !parsed.is_fresh_for(Duration::ZERO) {
        return Err(IdentityError::Response);
    }
    Ok(parsed)
}

impl IdentityClient {
    pub async fn meeting_ice_servers(&self, session: &Session) -> Result<IceServers> {
        self.require_session(session)?;
        let client = self.clone();
        let token = Zeroizing::new(session.access_token().to_owned());
        let started = Instant::now();
        let started_wall = SystemTime::now();
        let result = tokio::task::spawn_blocking(move || {
            client.meeting_ice_with_token(&token, started, started_wall)
        })
        .await
        .map_err(|_| IdentityError::Network)?;
        self.require_session(session)?;
        result
    }

    fn meeting_ice_with_token(
        &self,
        token: &str,
        started: Instant,
        started_wall: SystemTime,
    ) -> Result<IceServers> {
        let body = self
            .transport
            .json(
                &endpoint(&self.config.api_base, "/api/meeting/ice-servers"),
                token,
                "{}",
            )
            .map_err(|error| match error {
                IdentityError::Http(401) => IdentityError::Token,
                IdentityError::Http(403) => IdentityError::Forbidden,
                IdentityError::Http(503) => IdentityError::MeetingUnavailable,
                other => other,
            })?;
        parse(&body, started, started_wall)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_ice_is_bounded_by_both_lifetimes_even_if_wall_clock_moves() {
        let monotonic = Instant::now();
        let wall = SystemTime::now();
        // Synthetic declared expiry can be later than TTL (skew), or sooner
        // (token deadline); neither circumstance extends the shorter bound.
        let body = |expiry: SystemTime, ttl: u16| {
            let at = OffsetDateTime::from(expiry);
            let expires = format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:09}Z",
                at.year(),
                u8::from(at.month()),
                at.day(),
                at.hour(),
                at.minute(),
                at.second(),
                at.nanosecond()
            );
            serde_json::json!({
                "iceServers": [{"urls": ["turn:127.0.0.1:3478"],
                    "username": "fixture-test", "credential": "fixture-only"}],
                "ttlSeconds": ttl,
                "expiresAt": expires,
            })
            .to_string()
        };
        let ice = parse(
            body(wall + Duration::from_secs(30), 2).as_bytes(),
            monotonic,
            wall,
        )
        .unwrap();
        assert!(ice.fresh_at(Duration::ZERO, monotonic, wall));
        assert!(!ice.fresh_at(
            Duration::ZERO,
            monotonic + Duration::from_secs(2),
            wall - Duration::from_secs(60)
        ));
        let ice = parse(
            body(wall + Duration::from_secs(2), 30).as_bytes(),
            monotonic,
            wall,
        )
        .unwrap();
        assert!(!ice.fresh_at(
            Duration::ZERO,
            monotonic + Duration::from_secs(2),
            wall - Duration::from_secs(60)
        ));
        assert!(!ice.fresh_at(Duration::ZERO, monotonic, wall + Duration::from_secs(2)));
        // Shorter-than-production but longer-than-margin grant: keep the exact
        // existing ordinary 60s and group 30/15s boundaries. A backwards
        // wall clock must not postpone those selection/refresh decisions.
        let ice = parse(
            body(wall + Duration::from_secs(600), 90).as_bytes(),
            monotonic,
            wall,
        )
        .unwrap();
        for (margin, last_valid) in [(60, 29), (30, 59), (15, 74)] {
            assert!(ice.fresh_at(
                Duration::from_secs(margin),
                monotonic + Duration::from_secs(last_valid),
                wall - Duration::from_secs(1)
            ));
            assert!(!ice.fresh_at(
                Duration::from_secs(margin),
                monotonic + Duration::from_secs(last_valid + 1),
                wall - Duration::from_secs(1)
            ));
        }
        // A reply after its entire TTL is already unusable.
        assert!(parse(
            body(wall + Duration::from_secs(30), 2).as_bytes(),
            monotonic - Duration::from_secs(3),
            wall - Duration::from_secs(3)
        )
        .is_err());
    }
}
