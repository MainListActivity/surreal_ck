//! One ordered in-memory outbox per accepted chat. Never crosses a logout or peer switch.
use std::time::{Duration, Instant};
use surreal_ck_native_signaling::ResumeKey;

pub const MAGIC: &[u8] = b"JJCHAT1";
// 0.1.3 treats every binary packet as a file. On first contact only, exchange a
// plain notice it can display. This is NOT proof: the usual handshake still runs.
pub const UPGRADE: &str = "请升级吉吉客户端后重新邀请，对方使用新版消息回执。";
#[derive(Default)]
pub struct Introduction {
    opened: Option<Instant>,
    announced: bool,
    received: bool,
}
#[derive(PartialEq, Debug)]
pub enum Next {
    Wait,
    Announce,
    Challenge,
    Expired,
}
impl Introduction {
    pub fn opened(&mut self, now: Instant) {
        self.opened = Some(now);
    }
    pub fn notice(&mut self) {
        self.received = true;
    }
    pub fn next(&mut self, now: Instant) -> Next {
        let Some(start) = self.opened else {
            return Next::Wait;
        };
        let elapsed = now.duration_since(start);
        // Older receivers discard texts arriving before their open callback.
        if !self.announced && elapsed >= Duration::from_secs(1) {
            self.announced = true;
            return Next::Announce;
        }
        if self.announced && self.received {
            self.opened = None;
            return Next::Challenge;
        }
        if elapsed >= Duration::from_secs(10) {
            return Next::Expired;
        }
        Next::Wait
    }
}
#[test]
fn legacy_peer_only_gets_an_upgrade_notice() {
    let mut intro = Introduction::default();
    let now = Instant::now();
    intro.opened(now);
    assert_eq!(intro.next(now), Next::Wait);
    assert_eq!(intro.next(now + Duration::from_secs(2)), Next::Announce);
    assert_eq!(intro.next(now + Duration::from_secs(10)), Next::Expired);
}
#[test]
fn early_notice_still_requires_mutual_handshake() {
    let mut intro = Introduction::default();
    let now = Instant::now();
    intro.notice();
    assert_eq!(intro.next(now), Next::Wait);
    intro.opened(now);
    let later = now + Duration::from_secs(2);
    assert_eq!(intro.next(later), Next::Announce);
    assert_eq!(intro.next(later), Next::Challenge);
    assert_eq!(intro.next(later), Next::Wait);
}
// WebRTC dispatches on_open and on_message independently. Never accept application
// data before mutual proof. Buffer at most the first bounded challenge until open.
#[derive(Default)]
pub struct EarlyHello(Option<Vec<u8>>);
impl EarlyHello {
    pub fn hold(&mut self, bytes: Vec<u8>) -> bool {
        if self.0.is_some() || !bytes.starts_with(b"JJCHAT1H") || !matches!(bytes.len(), 72 | 136) {
            return false;
        }
        self.0 = Some(bytes);
        true
    }
    pub fn take(&mut self) -> Option<Vec<u8>> {
        self.0.take()
    }
}
pub enum Effect {
    Reply(Vec<u8>),
    Ready,
    Incoming(u64, String),
    Delivered(u64, String),
    End,
    Ignore,
}
#[derive(Default)]
pub struct Link {
    pub target: String,
    pub caller: bool,
    pub key: Option<ResumeKey>,
    pub established: bool,
    pub ready: bool,
    challenge: String,
    sent: u64,
    received: u64,
    pending: Option<(u64, String)>,
    last_tx: Option<Instant>,
    last_rx: Option<Instant>,
}
fn packet(tag: u8, data: &[u8]) -> Vec<u8> {
    [MAGIC, &[tag], data].concat()
}
impl Link {
    pub fn open(&mut self) -> Option<Vec<u8>> {
        self.ready = false;
        self.last_tx = None;
        self.last_rx = Some(Instant::now());
        self.challenge = ResumeKey::random().ok()?;
        let mut hello = self.challenge.clone();
        if self.caller && self.key.is_none() {
            let secret = ResumeKey::random().ok()?;
            self.key = ResumeKey::from_channel(&secret);
            hello.push_str(&secret);
        }
        Some(packet(b'H', hello.as_bytes()))
    }
    pub fn input(&mut self, bytes: &[u8]) -> Option<Effect> {
        let (&tag, data) = bytes.strip_prefix(MAGIC)?.split_first()?;
        self.last_rx = Some(Instant::now());
        if tag == b'H' && !self.ready {
            if data.len() == 128 && !self.caller && self.key.is_none() {
                self.key = ResumeKey::from_channel(std::str::from_utf8(&data[64..]).ok()?);
            } else if data.len() != 64 {
                return None;
            }
            let nonce = std::str::from_utf8(&data[..64]).ok()?;
            if !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let tag = self
                .key
                .as_ref()?
                .proof(&format!("{}/{nonce}", self.caller));
            return Some(Effect::Reply(packet(b'V', &tag)));
        }
        if tag == b'V' && !self.ready && !self.challenge.is_empty() {
            if !self
                .key
                .as_ref()?
                .verify(&format!("{}/{}", !self.caller, self.challenge), data)
            {
                return None;
            }
            self.ready = true;
            self.established = true;
            return Some(Effect::Ready);
        }
        if !self.ready {
            return None;
        }
        match tag {
            b'P' => Some(Effect::Reply(packet(b'Q', &[]))),
            b'Q' => Some(Effect::Ignore),
            b'X' => Some(Effect::End),
            b'M' | b'A' if data.len() >= 8 => {
                let id = u64::from_be_bytes(data[..8].try_into().ok()?);
                if tag == b'A' {
                    if data.len() != 8 || id != self.sent {
                        return Some(Effect::Ignore);
                    }
                    return Some(match self.pending.take() {
                        Some((op, text)) => Effect::Delivered(op, text),
                        None => Effect::Ignore,
                    });
                }
                if id <= self.received {
                    return Some(Effect::Reply(packet(b'A', &id.to_be_bytes())));
                }
                let text = std::str::from_utf8(&data[8..]).ok()?;
                if id != self.received.checked_add(1)?
                    || text.trim().is_empty()
                    || text.len() > 16384
                {
                    return None;
                }
                Some(Effect::Incoming(id, text.to_owned()))
            }
            _ => None,
        }
    }
    pub fn accepted(&mut self, id: u64) -> Vec<u8> {
        self.received = id;
        packet(b'A', &id.to_be_bytes())
    }
    pub fn next_sequence(&self) -> Option<u64> {
        self.sent.checked_add(1)
    }
    pub fn queue(&mut self, op: u64, text: String) -> bool {
        if self.pending.is_some() {
            return false;
        }
        let Some(next) = self.next_sequence() else {
            return false;
        };
        self.sent = next;
        self.pending = Some((op, text));
        self.last_tx = None;
        true
    }
    pub fn stalled(&self) -> bool {
        self.last_rx
            .is_some_and(|at| at.elapsed() > Duration::from_secs(16))
    }
    pub fn bye(&self) -> Vec<u8> {
        packet(b'X', &[])
    }
    pub fn tick(&mut self) -> Option<Vec<u8>> {
        if !self.ready
            || self
                .last_tx
                .is_some_and(|t| t.elapsed() < Duration::from_secs(3))
        {
            return None;
        }
        self.last_tx = Some(Instant::now());
        Some(match &self.pending {
            Some((_, text)) => packet(
                b'M',
                &[self.sent.to_be_bytes().as_slice(), text.as_bytes()].concat(),
            ),
            None => packet(b'P', &[]),
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn open(a: &mut Link, b: &mut Link) {
        let x = a.open().unwrap();
        let y = b.open().unwrap();
        let Effect::Reply(v) = a.input(&y).unwrap() else {
            panic!()
        };
        let Effect::Reply(w) = b.input(&x).unwrap() else {
            panic!()
        };
        assert!(matches!(a.input(&w), Some(Effect::Ready)));
        assert!(matches!(b.input(&v), Some(Effect::Ready)));
    }
    #[test]
    fn lost_ack_and_lost_message() {
        let mut a = Link {
            caller: true,
            ..Default::default()
        };
        let mut b = Link::default();
        open(&mut a, &mut b);
        assert!(a.queue(9, "first".into()));
        assert!(!a.queue(10, "second".into()));
        let data = a.tick().unwrap();
        let Effect::Incoming(id, _) = b.input(&data).unwrap() else {
            panic!()
        };
        let lost = b.accepted(id);
        open(&mut a, &mut b);
        let Effect::Reply(ack) = b.input(&a.tick().unwrap()).unwrap() else {
            panic!()
        };
        assert_eq!(lost, ack);
        assert!(matches!(a.input(&ack), Some(Effect::Delivered(9, _))));
        assert!(a.queue(10, "second".into()));
        let _lost = a.tick().unwrap();
        open(&mut a, &mut b);
        assert!(matches!(a.input(&ack), Some(Effect::Ignore)));
        assert!(matches!(
            b.input(&a.tick().unwrap()),
            Some(Effect::Incoming(2, _))
        ));
    }

    #[test]
    fn fresh_peer_cannot_receive_pending_text() {
        let mut a = Link {
            caller: true,
            ..Default::default()
        };
        let mut b = Link::default();
        open(&mut a, &mut b);
        assert!(a.queue(1, "private".into()));
        let hello = a.open().unwrap();
        let mut stranger = Link::default();
        let _ = stranger.open();
        assert!(stranger.input(&hello).is_none());
        assert!(a.input(&packet(b'V', &[0; 32])).is_none());
        assert!(a.tick().is_none());
    }
    #[test]
    fn identical_text_is_two_operations_not_one() {
        let mut a = Link {
            caller: true,
            ..Default::default()
        };
        let mut b = Link::default();
        open(&mut a, &mut b);
        for op in 1..=2 {
            assert!(a.queue(op, "same".into()));
            let frame = a.tick().unwrap();
            let Effect::Incoming(id, text) = b.input(&frame).unwrap() else {
                panic!()
            };
            assert_eq!(id, op);
            assert_eq!(text, "same");
            let ack = b.accepted(id);
            assert!(matches!(b.input(&frame), Some(Effect::Reply(_))));
            assert!(matches!(a.input(&ack),Some(Effect::Delivered(i,_)) if i==op));
        }
    }

    #[test]
    fn message_callback_can_precede_open_without_losing_the_challenge() {
        let mut a = Link {
            caller: true,
            ..Default::default()
        };
        let mut b = Link::default();
        open(&mut a, &mut b);
        assert!(a.queue(1, "preserved".into()));
        let mut held = EarlyHello::default();
        assert!(!held.hold(packet(b'M', &[0; 64])));
        let early = b.open().unwrap();
        assert!(held.hold(early.clone()));
        assert!(!held.hold(early));
        let hello = a.open().unwrap();
        assert!(a.tick().is_none());
        let Effect::Reply(response) = a.input(&held.take().unwrap()).unwrap() else {
            panic!()
        };
        let Effect::Reply(proof) = b.input(&hello).unwrap() else {
            panic!()
        };
        assert!(matches!(a.input(&proof), Some(Effect::Ready)));
        assert!(matches!(b.input(&response), Some(Effect::Ready)));
        assert!(matches!(
            b.input(&a.tick().unwrap()),
            Some(Effect::Incoming(1, _))
        ));
    }
}
