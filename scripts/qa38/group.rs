// Injected only into the disposable group_screen test tree.
impl Controller {
    pub(in crate::identity_ui) fn qa_step(self, line: &str) {
        use v2::{MemberStatus as M, Request as R};
        let Some(key) = self.key.get_untracked() else {
            return;
        };
        if !self.current(&key) || key.workspace != "jiji-016-group38-a" {
            return;
        }
        let s = self.snapshot.get_untracked();
        let Some(local) = gc::member_key(&s.local) else {
            return;
        };
        let directory = self.identity.get_untracked().directory;
        let who = |letter: &str| {
            directory
                .members
                .iter()
                .find(|m| {
                    !m.pending && m.email == format!("qa-jiji-016-group38-{letter}@qa.maplayer.top")
                })
                .and_then(|m| gc::member_key(&m.id).map(str::to_owned))
        };
        let (Some(a), Some(b), Some(c)) = (who("a"), who("b"), who("c")) else {
            return;
        };
        let Some((action, case)) = line.split_once(':') else {
            return;
        };
        if !matches!(case, "live" | "negative" | "expiry") {
            return;
        }
        let Ok(run) = std::env::var("GITHUB_RUN_ID") else {
            return;
        };
        let trial=std::env::var("JIJI_TRIAL").unwrap_or_default();
        let name = format!("qa-{run}-{}-{trial}-{case}",std::env::consts::OS);
        let room = s
            .rooms
            .iter()
            .find(|(_, r)| r.meta.name == name && r.meta.creator == a);
        let invite = s
            .invites
            .iter()
            .find(|i| i.group.name == name && i.group.creator == a);
        let others = [&a, &b, &c]
            .into_iter()
            .filter(|m| m.as_str() != local && s.online.get(*m) == Some(&true))
            .count();
        if action == "poll" {
            let mut links = 0;
            let mut mask = 0u8;
            let mut flags = 0u8;
            let mut n = 0;
            let mut ack = 0;
            if let Some((_, r)) = room {
                for m in &r.members {
                    match m.status {
                        M::Connected => links += 1,
                        M::Rejected if m.member == b => flags |= 1,
                        M::Revoked if m.member == c => flags |= 2,
                        M::Expired if m.member == b => flags |= 4,
                        M::Expired if m.member == c => flags |= 8,
                        _ => {}
                    }
                }
                n = r.messages.len();
                for row in &r.messages {
                    let bit = match row.row.text.as_str() {
                        "early" if row.sender == a => 1,
                        "offline" if row.sender == b => 16,
                        "alpha" if row.sender == a => 2,
                        "bravo" if row.sender == b => 4,
                        "charlie" if row.sender == c => 8,
                        _ => 0,
                    };
                    mask |= bit;
                    if row.sender == local
                        && row.targets.len() == (if bit == 1 || bit == 16 { 1 } else { 2 })
                        && row.confirmed == row.targets
                    {
                        ack |= bit;
                    }
                }
            }
            eprintln!(
                "QA38 group {} {} {} {} {links} {mask} {n} {flags} {ack} {}",
                s.availability == v2::Availability::Supported,
                others,
                invite.is_some(),
                room.is_some(),
                self.pending.get_untracked()
            );
            return;
        }
        let request = match action {
            "create" if a == local && room.is_none() && others == 2 => R::Create {
                name,
                members: vec![b, c],
            },
            "join" if invite.is_some() => R::Join(invite.unwrap().group.id.clone()),
            "reject" if invite.is_some() => R::Reject(invite.unwrap().group.id.clone()),
            "revoke" if room.is_some() && a == local => R::Revoke(room.unwrap().0.clone(), c),
            "history" => R::OpenHistory,
            "offline" | "early" | "alpha" | "bravo" | "charlie"
                if room.is_some_and(|(_, r)| r.ready) =>
            {
                R::Send(room.unwrap().0.clone(), action.to_owned())
            }
            _ => return,
        };
        self.request(&key, request, None);
    }
}
