//! Explicitly synthetic authority for native UI / Handle request tests.
//! No login, real contacts, transport, user storage or capture.
use super::*;

#[derive(Clone, Copy, Debug)]
enum Step {
    Ready,
    FirstAck,
    AllAck,
    Drop,
    ReadAll,
    Unknown,
    Failure,
    CloseWatch,
    IdentityMismatch,
    NormalClear,
}

struct Sample {
    snapshot: parallel::Snapshot,
    next: u64,
    sequence: u64,
    group: Direct,
}
const LOCAL: &str = "example-member-3";
const FIRST: &str = "example-member-0";
const SECOND: &str = "example-member-1";
const THIRD: &str = "example-member-2";

fn row(direct: &Direct, seq: u64, mine: bool, body: String) -> Message {
    Message {
        id: direct.message_id(mine, seq),
        mine,
        text: body,
        delivery: Delivery::Sent,
        at: std::time::UNIX_EPOCH + std::time::Duration::from_secs(9 * 3600 + seq),
    }
}
fn activity(row: &Message, unread: u64, pinned: bool, muted: bool) -> Activity {
    let mut activity = Activity::default();
    activity.unread = unread;
    activity.pinned = pinned;
    activity.muted = muted;
    activity.latest = (!row.mine).then(|| row.id.clone());
    activity
}
fn direct(peer: &str) -> Direct {
    Direct::new("example-workspace", LOCAL, peer, "fixture-invitation").unwrap()
}
fn channel(peer: &str, unread: u64, pinned: bool, muted: bool) -> parallel::Channel {
    let d = direct(peer);
    let received = row(&d, 1, false, format!("合成已确认收件 {peer}"));
    parallel::Channel {
        activity: Some(activity(&received, unread, pinned, muted)),
        peer: Some(peer.into()),
        conversation: Some(d.conversation),
        connected: true,
        supports_group: true,
        status: String::new(),
        listening: false,
        invitations: Vec::new(),
        messages: vec![received],
    }
}
impl Sample {
    fn new() -> Self {
        let members = vec![FIRST.to_owned(), SECOND.to_owned(), LOCAL.to_owned()];
        let group = Direct::group("example-workspace", LOCAL, &members);
        let mut snapshot = parallel::Snapshot {
            local: LOCAL.to_owned(),
            ..Default::default()
        };
        snapshot.directs.insert(1, channel(FIRST, 2, true, true));
        snapshot.directs.insert(2, channel(SECOND, 1, false, false));
        snapshot.groups.insert(
            group.conversation.clone(),
            parallel::Group {
                members,
                joined: BTreeSet::from([FIRST.to_owned()]),
                ..Default::default()
            },
        );
        Self {
            snapshot,
            next: 2,
            sequence: 3,
            group,
        }
    }
    fn listen(&mut self) -> parallel::Response {
        self.next += 1;
        self.snapshot.directs.insert(
            self.next,
            parallel::Channel {
                activity: None,
                peer: None,
                conversation: None,
                connected: false,
                supports_group: false,
                status: "合成通道待邀请".into(),
                listening: true,
                invitations: vec![("fixture-invitation-third".into(), THIRD.into())],
                messages: Vec::new(),
            },
        );
        parallel::Response::Listening(self.next)
    }
    fn change(activity: &mut Activity, change: Change) {
        match change {
            Change::Pin(value) => activity.pinned = value,
            Change::Mute(value) => activity.muted = value,
            Change::ReadThrough(id) if activity.latest.as_ref() == Some(&id) => activity.unread = 0,
            Change::ReadThrough(_) => {}
        }
    }
    fn command(&mut self, request: parallel::Request) -> Result<parallel::Response, String> {
        use parallel::{Request, Response};
        match request {
            Request::Listen { relay } => {
                eprintln!("chat-activity-fixture:listen={relay}");
                Ok(self.listen())
            }
            Request::Invite(lane, peer) => {
                eprintln!("chat-activity-fixture:invite={lane}:{peer}");
                if self
                    .snapshot
                    .directs
                    .values()
                    .any(|c| c.peer.as_deref() == Some(peer.as_str()))
                {
                    return Err("合成成员已连接".into());
                }
                if !self
                    .snapshot
                    .directs
                    .get(&lane)
                    .is_some_and(|c| c.listening)
                    || peer == LOCAL
                {
                    return Err("合成通道不可用".into());
                }
                self.snapshot
                    .directs
                    .insert(lane, channel(&peer, 0, false, false));
                Ok(Response::Accepted)
            }
            Request::Accept(lane, invitation) => {
                eprintln!("chat-activity-fixture:accept={lane}:{invitation}");
                let peer = self
                    .snapshot
                    .directs
                    .get(&lane)
                    .and_then(|c| c.invitations.iter().find(|i| i.0 == invitation))
                    .map(|i| i.1.clone())
                    .ok_or("合成邀请已失效")?;
                if self
                    .snapshot
                    .directs
                    .values()
                    .any(|c| c.peer.as_deref() == Some(peer.as_str()))
                {
                    return Err("合成成员已连接".into());
                }
                self.snapshot
                    .directs
                    .insert(lane, channel(&peer, 0, false, false));
                Ok(Response::Accepted)
            }
            Request::Reject(lane, invitation) => {
                eprintln!("chat-activity-fixture:reject={lane}:{invitation}");
                let c = self
                    .snapshot
                    .directs
                    .get_mut(&lane)
                    .ok_or("合成通道不可用")?;
                c.invitations.retain(|i| i.0 != invitation);
                Ok(Response::Accepted)
            }
            Request::Join(mut members) => {
                members.sort();
                eprintln!("chat-activity-fixture:join={}", members.join(","));
                let g = self
                    .snapshot
                    .groups
                    .get_mut(&self.group.conversation)
                    .ok_or("合成群不可用")?;
                if members != g.members {
                    return Err("合成群成员范围不匹配".into());
                }
                g.joined.insert(LOCAL.into());
                g.activity = Some(Activity::default());
                Ok(Response::Joined(self.group.conversation.clone()))
            }
            Request::Send(cid, body) => {
                self.sequence += 1;
                eprintln!("chat-activity-fixture:send={}:{}", cid.as_str(), body.len());
                if cid == self.group.conversation {
                    let g = self
                        .snapshot
                        .groups
                        .get_mut(&cid)
                        .filter(|g| g.ready)
                        .ok_or("合成群未就绪")?;
                    let mut r = row(&self.group, self.sequence, true, body);
                    r.id = self
                        .group
                        .group_message(LOCAL, &format!("{:032x}", self.sequence));
                    r.delivery = Delivery::Sending;
                    let id = r.id.clone();
                    g.messages.push(parallel::GroupMessage {
                        sender: LOCAL.into(),
                        row: r,
                        confirmed: BTreeSet::new(),
                    });
                    Ok(Response::Queued(id))
                } else {
                    let c = self
                        .snapshot
                        .directs
                        .values_mut()
                        .find(|c| c.connected && c.conversation.as_ref() == Some(&cid))
                        .ok_or("合成通道未连接")?;
                    let peer = c.peer.as_ref().ok_or("合成成员未知")?;
                    let r = row(&direct(peer), self.sequence, true, body);
                    let id = r.id.clone();
                    c.messages.push(r);
                    Ok(Response::Queued(id))
                }
            }
            Request::Change(cid, change) => {
                eprintln!(
                    "chat-activity-fixture:change={}:{}",
                    cid.as_str(),
                    match &change {
                        Change::Pin(_) => "pin",
                        Change::Mute(_) => "mute",
                        Change::ReadThrough(_) => "read",
                    }
                );
                let a = self
                    .snapshot
                    .directs
                    .values_mut()
                    .find(|c| c.conversation.as_ref() == Some(&cid))
                    .and_then(|c| c.activity.as_mut())
                    .or_else(|| {
                        self.snapshot
                            .groups
                            .get_mut(&cid)
                            .and_then(|g| g.activity.as_mut())
                    })
                    .ok_or("合成活动未知")?;
                Self::change(a, change);
                Ok(Response::Accepted)
            }
            Request::Leave(cid) => {
                self.snapshot.groups.remove(&cid);
                Ok(Response::Accepted)
            }
            Request::Close(lane) => {
                if let Some(c) = self.snapshot.directs.remove(&lane)
                    && let Some(peer) = c.peer
                {
                    for g in self.snapshot.groups.values_mut() {
                        if g.joined.remove(&peer) {
                            g.ready = false;
                        }
                    }
                }
                Ok(Response::Accepted)
            }
        }
    }
    fn step(&mut self, step: Step) {
        eprintln!("chat-activity-fixture:step={step:?}");
        match step {
            Step::ReadAll => {
                for channel in self.snapshot.directs.values_mut() {
                    if let Some(a) = channel.activity.as_mut()
                        && let Some(id) = a.latest.clone()
                    {
                        Self::change(a, Change::ReadThrough(id));
                    }
                }
                return;
            }
            Step::Unknown => {
                if let Some(channel) = self.snapshot.directs.get_mut(&1) {
                    channel.activity = None;
                }
                return;
            }
            Step::Failure => {
                self.snapshot.error = Some("合成读取失败：不是空目录".into());
                return;
            }
            Step::IdentityMismatch => {
                self.snapshot.local = "unverified-synthetic-member".into();
                return;
            }
            Step::NormalClear => {
                self.snapshot = parallel::Snapshot::default();
                return;
            }
            Step::CloseWatch => unreachable!(),
            _ => {}
        }
        let Some(g) = self.snapshot.groups.get_mut(&self.group.conversation) else {
            return;
        };
        match step {
            Step::Ready => {
                if g.joined.contains(LOCAL) {
                    g.joined.insert(FIRST.into());
                    g.joined.insert(SECOND.into());
                    g.ready = true;
                    if let Some(c) = self.snapshot.directs.get_mut(&2) {
                        c.connected = true;
                        c.supports_group = true;
                    }
                }
            }
            Step::FirstAck | Step::AllAck => {
                if let Some(m) = g
                    .messages
                    .iter_mut()
                    .find(|m| m.row.mine && m.row.delivery == Delivery::Sending)
                {
                    m.confirmed.insert(FIRST.into());
                    if matches!(step, Step::AllAck) {
                        m.confirmed.insert(SECOND.into());
                        m.row.delivery = Delivery::Sent;
                    }
                }
            }
            Step::Drop => {
                if let Some(c) = self.snapshot.directs.get_mut(&2) {
                    c.connected = false;
                    c.supports_group = false;
                }
                g.joined.remove(SECOND);
                g.ready = false;
                for m in &mut g.messages {
                    if m.row.mine && m.row.delivery == Delivery::Sending {
                        m.row.delivery = Delivery::Failed;
                    }
                }
            }
            Step::ReadAll
            | Step::Unknown
            | Step::Failure
            | Step::CloseWatch
            | Step::IdentityMismatch
            | Step::NormalClear => unreachable!(),
        }
    }
}

pub(in crate::identity_ui) fn fixture(is_parallel: bool) -> impl IntoElement {
    use super::super::super::parallel_v2::Availability;
    let availability = if std::env::args().any(|a| a == "--locale-legacy-route") {
        Some(Availability::Unsupported)
    } else if std::env::args().any(|a| a == "--locale-legacy-failed") {
        Some(Availability::Failed)
    } else {
        None
    };
    fixture_with_capability(is_parallel, availability)
}

fn fixture_with_capability(
    is_parallel: bool,
    availability: Option<super::super::super::parallel_v2::Availability>,
) -> impl IntoElement {
    use super::super::super::parallel_v2 as v2;
    // Observe the actual platform's lifecycle; do not override its foreground
    // guard for either the native screenshot or the headless fixture.
    effect(move || eprintln!("chat-activity-fixture:lifecycle={}", lifecycle().name()));
    if !is_parallel {
        let mut source = super::super::fixture();
        // Keep both incoming rows in the initial viewport, including on phones.
        source.chat.messages.truncate(1);
        let mut latest = source.chat.messages[0].clone();
        latest.id = source.chat.direct.as_ref().unwrap().message_id(false, 2);
        latest.text = "第二条未读示例消息".into();
        source.chat.activity = Some(activity(&latest, 2, false, false));
        source.chat.messages.push(latest);
        let state = signal(source);
        let (commands, input) = async_channel::unbounded();
        spawn(async move {
            while let Ok(command) = input.recv().await {
                if let Command::Chat(_, _, Action::Change(cid, change)) = command {
                    let mut next = state.get_untracked();
                    if next.chat.conversation_id() == Some(&cid)
                        && let Some(activity) = next.chat.activity.as_mut()
                    {
                        Sample::change(activity, change);
                        eprintln!(
                            "chat-activity-fixture:direct={}:{}:{}",
                            activity.unread, activity.pinned, activity.muted
                        );
                        state.set(next);
                    }
                }
            }
        });
        return frame(state, commands).into_element();
    }
    let source = member_fixture_source(false);
    let state = signal(source);
    let witness = signal(String::new());
    let (commands, input) = async_channel::unbounded();
    // Same two controllers and actual UI route as the formal application;
    // authority responds only within the local synthetic command queue.
    let group = availability.map(|availability| {
        let group = super::super::group_screen::Controller::new(state, commands.clone());
        group.scope(7, 1, true);
        group.update(
            7,
            1,
            v2::Snapshot {
                availability,
                history: v2::LocalHistory::Ready,
                ..Default::default()
            },
        );
        group
    });
    let (steps, controls) = async_channel::unbounded();
    for (key, step) in [
        ("f8", Step::Ready),
        ("f9", Step::FirstAck),
        ("f10", Step::AllAck),
        ("f7", Step::Drop),
        ("ctrl+1", Step::ReadAll),
        ("ctrl+2", Step::Unknown),
        ("ctrl+3", Step::Failure),
        ("ctrl+4", Step::CloseWatch),
        ("ctrl+5", Step::IdentityMismatch),
        ("ctrl+6", Step::NormalClear),
    ] {
        let steps = steps.clone();
        on_key_with(
            key,
            KeyOptions {
                when: nsh_core::keymap::When::Always,
                ..Default::default()
            },
            move |_| {
                let _ = steps.try_send(step);
            },
        );
    }
    on_key("f6", move |_| {
        state.update(|s| {
            s.epoch += 1;
            s.chat.invalidate();
        })
    });
    on_key_with(
        "ctrl+7",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| {
            // Verified directory changes while the same actor / epoch emits no
            // new watch update. This must freeze the old local identity now.
            state.update(|s| {
                for member in &mut s.directory.chat_members {
                    if member.id == LOCAL {
                        member.pending = true;
                    }
                }
                for member in &mut s.directory.members {
                    if member.id == LOCAL {
                        member.pending = true;
                    }
                }
            });
        },
    );
    spawn(async move {
        while let Ok(command) = input.recv().await {
            match command {
                Command::Chat(_, _, Action::Parallel(port)) => {
                    if availability.is_some() {
                        assert!(
                            availability == Some(v2::Availability::Unsupported),
                            "a failed probe must never start the old actor in this acceptance"
                        );
                        eprintln!("locale-legacy:explicit-parallel-start");
                    }
                    let mut sample = Sample::new();
                    loop {
                        tokio::select! {
                            request = port.isolated_ui_request() => {
                                let Some((request, reply)) = request else { break; };
                                let result = sample.command(request); let _ = reply.send(result);
                            }
                            control = controls.recv() => {
                                let Ok(step) = control else { break; };
                                if matches!(step, Step::CloseWatch) {
                                    eprintln!("chat-activity-fixture:watch-closed");
                                    break;
                                }
                                sample.step(step);
                            }
                        }
                        if let Some(group) = sample.snapshot.groups.get(&sample.group.conversation)
                        {
                            let receipt = format!(
                                "{}:{}:{:?}:{}",
                                group.ready,
                                group.joined.len(),
                                group.messages.last().map(|r| r.row.delivery),
                                group.messages.last().map_or(0, |r| r.confirmed.len())
                            );
                            eprintln!("chat-activity-fixture:group={receipt}");
                            witness.set(format!("群回执:{receipt}"));
                        }
                        port.isolated_ui_publish(sample.snapshot.clone());
                    }
                }
                Command::Group(7, 1, v2::Request::Refresh) if availability.is_some() => {
                    let capability = availability.unwrap();
                    let group = group.unwrap();
                    eprintln!(
                        "locale-legacy:refresh={}",
                        if capability == v2::Availability::Failed {
                            "Failed"
                        } else {
                            "Unsupported"
                        }
                    );
                    group.update(
                        7,
                        1,
                        v2::Snapshot {
                            availability: capability,
                            history: v2::LocalHistory::Ready,
                            ..Default::default()
                        },
                    );
                    group.reply(7, 1, Ok(v2::Response::Accepted));
                }
                Command::Chat(_, generation, Action::Stop) => state.update(|s| {
                    s.chat
                        .apply(generation, Update::Stopped("合成通道已关闭".into(), true))
                }),
                _ => eprintln!("chat-activity-fixture:unexpected-command"),
            }
        }
    });
    if std::env::args().any(|arg| arg == "--visual-parallel") {
        // Starts only the independent synthetic Handle, via the exact
        // controller used by the real explicit mode switch. Headless tests
        // separately exercise the existing production-facing switch button.
        let mut controller = Controller::new(state, commands);
        controller.fixture_witness = true;
        // Independently observe the real modal state; never close it from
        // this witness or bypass the actual Escape key.
        effect(move || {
            eprintln!(
                "chat-activity-fixture:settings={}",
                controller.settings.get()
            )
        });
        let started = signal(false);
        effect(move || {
            if !started.get_untracked() {
                started.set(true);
                assert!(controller.start());
            }
        });
        on_key_with(
            "f4",
            KeyOptions {
                when: nsh_core::keymap::When::Always,
                ..Default::default()
            },
            move |_| {
                // This is the synthetic authority visual runner's explicit Join
                // action. The ordinary dialog's actual Join button is separately
                // exercised in the headless interaction test.
                if let Some(key) = controller.key.get_untracked() {
                    let proposal = controller
                        .snapshot
                        .get_untracked()
                        .groups
                        .keys()
                        .next()
                        .cloned();
                    if let Some(proposal) = proposal
                        && controller.group_join_ready(&key, &proposal)
                        && let Some(group) =
                            controller.snapshot.get_untracked().groups.get(&proposal)
                    {
                        controller.request(
                            key,
                            parallel::Request::Join(group.members.clone()),
                            None,
                        );
                    }
                }
            },
        );
        return view()
            .flex_1()
            .child(marker())
            .child(controller.screen(|| true, || true, |_| {}, signal(false), || {}))
            .into_element();
    }
    let main = if let Some(group) = group {
        let account = signal(false);
        view()
            .flex_1()
            .min_h(px(0.))
            .child(marker())
            .child(
                view()
                    .flex_1()
                    .min_h(px(0.))
                    .style_when(move || group.active(), |style| style.hidden())
                    .child(super::super::formal_panel_with_groups(
                        state,
                        commands,
                        account,
                        move || !group.active(),
                        |_| {},
                        || {},
                        (|| true, group),
                    )),
            )
            .child(when(
                move || group.active(),
                move || group.screen(|| true, || true, |_| {}, account),
            ))
            .into_element()
    } else {
        frame(state, commands).into_element()
    };
    view()
        .flex_1()
        .child(when(|| cfg!(test), move || text(move || witness.get())))
        .child(main)
        .into_element()
}

fn marker() -> impl IntoElement {
    view()
        .h(px(22.))
        .bg(rgb(0xffe7a2))
        .items_center()
        .justify_center()
        .child(text("示例 · 原生活动与在线群聊夹具 · 未连接真实服务").text_size(px(12.)))
}

fn frame(
    state: Signal<IdentityViewState>,
    commands: async_channel::Sender<Command>,
) -> impl IntoElement {
    view()
        .flex_1()
        .child(marker())
        .child(super::super::formal_panel_impl(
            state,
            commands,
            signal(false),
            || true,
            |_| {},
            || {},
            super::super::PanelOptions::legacy(|| true, false, false, false, true),
        ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::Root;

    #[test]
    fn formal_activity_parallel_projections_require_actual_confirmations() {
        let mut source = member_fixture_source(false);
        source.chat.phase = ChatPhase::Starting;
        let key = Key::current(&source).unwrap();
        let mut sample = Sample::new();
        let group = sample.group.conversation.clone();
        let first = direct(FIRST).conversation;
        let second = direct(SECOND).conversation;
        let drafts = BTreeMap::from([
            (first.as_str().to_owned(), "first draft".into()),
            (second.as_str().to_owned(), "second draft".into()),
        ]);
        let projection = |sample: &Sample| {
            project(
                &source,
                &key,
                &sample.snapshot,
                &drafts,
                None,
                ProjectionOptions {
                    pending: false,
                    authority_live: true,
                    english: false,
                },
                None,
            )
        };
        let before = projection(&sample);
        assert_eq!(before.conversations[0].id, first.as_str());
        assert_eq!(before.unread_total(), None);
        assert_eq!(before.badge_total(), None);
        assert_eq!(
            before
                .conversations
                .iter()
                .find(|c| c.id == first.as_str())
                .unwrap()
                .draft,
            "first draft"
        );
        assert_eq!(
            before
                .conversations
                .iter()
                .find(|c| c.id == second.as_str())
                .unwrap()
                .draft,
            "second draft"
        );
        let group_view = |data: vm::ScreenData| {
            data.conversations
                .into_iter()
                .find(|c| c.id == group.as_str())
                .unwrap()
        };
        assert!(!group_view(before).can_compose);
        let members = sample.snapshot.groups[&group].members.clone();
        sample.command(parallel::Request::Join(members)).unwrap();
        let joined = projection(&sample);
        assert_eq!(joined.unread_total(), Some(3));
        assert_eq!(joined.badge_total(), Some(1));
        assert!(!group_view(joined).can_compose);
        sample.step(Step::Ready);
        assert!(group_view(projection(&sample)).can_compose);
        sample.snapshot.directs.get_mut(&2).unwrap().status = "网络中断，正在自动重连。".into();
        // A still-live lease/old ready bit is not evidence that the recovering
        // channel is immediately available for this new group send.
        assert!(!group_view(projection(&sample)).can_compose);
        sample.snapshot.directs.get_mut(&2).unwrap().status.clear();
        assert!(group_view(projection(&sample)).can_compose);
        sample
            .command(parallel::Request::Send(
                group.clone(),
                "合成完整确认".into(),
            ))
            .unwrap();
        sample.step(Step::FirstAck);
        assert_eq!(
            group_view(projection(&sample))
                .messages
                .last()
                .unwrap()
                .delivery,
            vm::Delivery::Sending
        );
        sample.step(Step::AllAck);
        assert_eq!(
            group_view(projection(&sample))
                .messages
                .last()
                .unwrap()
                .delivery,
            vm::Delivery::GroupConfirmed
        );
        sample
            .command(parallel::Request::Send(
                group.clone(),
                "合成确认未齐".into(),
            ))
            .unwrap();
        sample.step(Step::Drop);
        let dropped = group_view(projection(&sample));
        assert!(!dropped.can_compose);
        assert_eq!(
            dropped.messages.last().unwrap().delivery,
            vm::Delivery::GroupUnconfirmed
        );
        let last_known = project(
            &source,
            &key,
            &sample.snapshot,
            &drafts,
            None,
            ProjectionOptions {
                pending: false,
                authority_live: false,
                english: false,
            },
            None,
        );
        assert_eq!(last_known.list_phase, vm::ReadPhase::Failed);
        let last_known = group_view(last_known);
        assert_eq!(last_known.messages.len(), dropped.messages.len());
        assert!(!last_known.activity_writable && !last_known.can_compose);
        assert!(
            sample
                .command(parallel::Request::Send(group.clone(), "不得发送".into()))
                .is_err()
        );
        source.epoch += 1;
        assert!(
            project(
                &source,
                &key,
                &sample.snapshot,
                &drafts,
                None,
                ProjectionOptions {
                    pending: false,
                    authority_live: true,
                    english: false
                },
                None,
            )
            .conversations
            .is_empty()
        );
    }

    #[component]
    fn ParallelActivityFixture() -> impl IntoElement {
        fixture(true)
    }

    #[component]
    fn LegacyUnsupportedLocaleFixture() -> impl IntoElement {
        fixture_with_capability(
            true,
            Some(super::super::super::super::parallel_v2::Availability::Unsupported),
        )
    }
    #[component]
    fn LegacyFailedLocaleFixture() -> impl IntoElement {
        fixture_with_capability(
            true,
            Some(super::super::super::super::parallel_v2::Availability::Failed),
        )
    }
    #[test]
    fn english_and_chinese_legacy_group_route_requires_real_unsupported_and_explicit_control()
    -> Result<(), String> {
        for english in [false, true] {
            let tr = |zh, en| if english { en } else { zh };
            for (width, height) in [(1180., 760.), (800., 560.), (1440., 900.), (390., 844.)] {
                let mut failed = nsh_testing::Headless::start(crate::lang::test_host_config(
                    Root::of::<LegacyFailedLocaleFixture>(),
                    english,
                ))
                .map_err(|e| e.to_string())?;
                failed.set_viewport(Size::new(px(width), px(height)))?;
                failed.wait_for(tr("群聊", "Groups"))?;
                failed.press(tr("群聊", "Groups"))?;
                let failure = tr(
                    "text:无法确认新建群服务状态，不会自动改用旧方式。请检查连接并刷新。",
                    "text:Could not confirm group setup. We will not silently fall back. Check your connection and refresh.",
                );
                failed.wait_for(failure)?;
                assert!(!failed.shows(tr(
                    "启用多会话与在线群聊（文字）",
                    "Enable multiple conversations and online group chats (text)"
                )));
                assert!(!failed.shows("id:parallel-chat-scroll"));
                failed.press(tr("刷新群聊状态", "Refresh group status"))?;
                failed.wait_for(failure)?;
                assert!(!failed.shows("id:parallel-chat-scroll"));
                drop(failed);
                let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
                    Root::of::<LegacyUnsupportedLocaleFixture>(),
                    english,
                ))
                .map_err(|e| e.to_string())?;
                app.set_viewport(Size::new(px(width), px(height)))?;
                app.wait_for(tr("群聊", "Groups"))?;
                app.press(tr("群聊", "Groups"))?;
                app.wait_for(tr("text:此工作区尚未启用新建群方式。返回消息，在连接设置启用多会话后，可按原来的方式建群。","text:This workspace does not have the new group setup yet. Return to messages and enable multiple conversations in Connection settings to use the existing method."))?;
                assert!(!app.shows("id:parallel-chat-scroll"));
                app.press(tr("返回消息", "Back to messages"))?;
                app.wait_for(tr("在线群聊", "Online group chat"))?;
                app.press(tr("在线群聊", "Online group chat"))?;
                app.press(tr("在线群聊连接设置", "Online group chat settings"))?;
                let enable = tr(
                    "启用多会话与在线群聊（文字）",
                    "Enable multiple conversations and online group chats (text)",
                );
                app.wait_for(enable)?;
                app.press(enable)?;
                app.wait_for("id:parallel-chat-scroll")?;
                app.wait_for(tr(
                    "text:当前成员：陆远；无法确认成员是否在线。",
                    "text:Current member: 陆远; online status unknown.",
                ))?;
                app.wait_for(tr(
                    "text:连接 1 · 林小满 · 已连接",
                    "text:Connection 1 · 林小满 · Connected",
                ))?;
                let create = tr("创建或加入群聊", "Create or join group chat");
                assert!(app.press(create).is_err());
                app.press(tr("选择群聊成员 林小满", "Select group member 林小满"))?;
                assert!(app.press(create).is_err());
                app.press(tr("选择群聊成员 陈宇", "Select group member 陈宇"))?;
                app.press(create)?;
                app.wait_for("text:群回执:false:2:None:0")?;
                app.wait_for(tr("text:重新加入", "text:Rejoin"))?;
                app.wait_for(tr(
                    "text:尚未连接或加入：陈宇。暂时不能发送。",
                    "text:Not connected or joined: 陈宇. Sending is unavailable.",
                ))?;
                assert!(!app.shows(tr(
                    "text:全部成员已确认送达",
                    "text:All members confirmed delivery"
                )));
            }
        }
        Ok(())
    }

    #[test]
    fn formal_activity_parallel_real_controls_wait_for_all_ack() -> Result<(), String> {
        for (width, height) in [(1440., 900.), (1024., 768.), (360., 800.)] {
            real_controls(width, height).map_err(|e| format!("{width}x{height}: {e}"))?;
        }
        Ok(())
    }

    fn real_controls(width: f32, height: f32) -> Result<(), String> {
        let mut app = start_parallel(width, height)?;
        app.wait_for("text:加入群聊")?;
        assert!(!app.shows("text:重新加入"));
        app.press("加入群聊")?;
        app.wait_for("text:重新加入")?;
        assert!(!app.shows("text:加入群聊"));
        app.press_key("escape")?;
        app.wait_for("text:群回执:false:2:None:0")?;
        app.wait_for("在线群聊")?;
        app.press("在线群聊")?;
        app.wait_for("打开会话 在线群聊 · 林小满、陈宇")?;
        app.press("打开会话 在线群聊 · 林小满、陈宇")?;
        app.wait_for("text:实验功能")?;
        app.wait_for(
            "text:所有成员要同时在线，离线期间收不到消息。所有成员须互相连接，仅支持文字。",
        )?;
        app.wait_for("text:尚未连接或加入：陈宇。暂时不能发送。")?;
        assert!(app.press("发送消息").is_err());
        app.press_key("f8")?;
        app.wait_for("text:群回执:true:3:None:0")?;
        app.wait_for("text:你已连接所有成员，大家均已加入；其他成员之间能否互相连接尚未确认。")?;
        for unavailable in [
            "发送图片",
            "添加附件",
            "提及成员",
            "发起语音通话",
            "发起视频会议",
            "查找聊天记录",
            "问问吉吉",
        ] {
            assert!(
                app.press(unavailable).is_err(),
                "unexpected text-only control: {unavailable}"
            );
        }
        app.type_text("text:输入消息，Shift + Enter 换行", "group-ack")?;
        app.press("发送消息")?;
        app.wait_for("text:群回执:true:3:Some(Sending):0")?;
        app.wait_for("text:group-ack")?;
        app.press_key("f9")?;
        app.wait_for("text:群回执:true:3:Some(Sending):1")?;
        assert!(!app.shows("text:全部成员已确认送达"));
        app.press_key("f10")?;
        app.wait_for("text:群回执:true:3:Some(Sent):2")?;
        app.wait_for("text:全部成员已确认送达")?;
        app.type_text("text:输入消息，Shift + Enter 换行", "group-unconfirmed")?;
        app.press("发送消息")?;
        app.wait_for("text:群回执:true:3:Some(Sending):0")?;
        app.wait_for("text:group-unconfirmed")?;
        app.press_key("f7")?;
        app.wait_for("text:群回执:false:2:Some(Failed):0")?;
        app.wait_for("text:未能确认全部送达")?;
        assert!(app.press("发送消息").is_err());
        app.press_key("ctrl+3")?;
        app.wait_for("text:会话状态未确认：合成读取失败：不是空目录")?;
        if width == 360. {
            app.press("返回")?;
        }
        assert!(app.press("重试").is_err());
        app.press("检查连接设置")?;
        app.wait_for("text:多会话 / 在线群聊 · 实验功能")?;
        app.press_key("escape")?;
        app.press_key("f6")?;
        app.wait_for("在线群聊")?;
        assert!(!app.shows("text:group-unconfirmed"));
        Ok(())
    }

    fn start_parallel(width: f32, height: f32) -> Result<nsh_testing::Headless, String> {
        let mut app = nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<
            ParallelActivityFixture,
        >()))
        .map_err(|error| error.to_string())?;
        app.set_viewport(Size::new(px(width), px(height)))?;
        app.wait_for("在线群聊")?;
        app.press("在线群聊")?;
        app.press("在线群聊连接设置")?;
        app.wait_for("启用多会话与在线群聊（文字）")?;
        app.press("启用多会话与在线群聊（文字）")?;
        app.wait_for("text:当前成员：陆远；无法确认成员是否在线。")?;
        app.wait_for("text:连接 3 · 待连接成员 · 尚未连接")?;
        Ok(app)
    }

    #[test]
    fn formal_activity_parallel_connection_settings_at_all_widths() -> Result<(), String> {
        for (width, height) in [(1440., 900.), (1024., 768.), (360., 800.), (390., 800.)] {
            let mut app = start_parallel(width, height)?;
            for reopen in [true, false] {
                app.wait_for("id:parallel-chat-scroll")?;
                app.wait_for("text:多会话 / 在线群聊 · 实验功能")?;
                app.wait_for("text:所有成员要同时在线，离线期间收不到消息。每位成员都须与其他成员建立连接。多会话模式仅支持文字，暂不支持会话历史搜索、文件侧栏、群文件、附件或通话。原单聊仍支持本机历史搜索、文件收发及通话。")?;
                app.press("关闭连接设置")?;
                app.wait_for("新建会话")?;
                assert!(!app.shows("id:parallel-chat-scroll"));
                if reopen {
                    app.press("新建会话")?;
                }
            }
        }
        Ok(())
    }

    #[test]
    fn formal_activity_parallel_closed_watch_is_read_only_with_real_stop() -> Result<(), String> {
        let mut app = start_parallel(1440., 900.)?;
        app.wait_for("text:加入群聊")?;
        assert!(!app.shows("text:重新加入"));
        app.press("加入群聊")?;
        app.wait_for("text:重新加入")?;
        assert!(!app.shows("text:加入群聊"));
        app.press_key("escape")?;
        app.wait_for("text:群回执:false:2:None:0")?;
        app.press("在线群聊")?;
        app.press("打开会话 在线群聊 · 林小满、陈宇")?;
        app.press_key("f8")?;
        app.wait_for("text:群回执:true:3:None:0")?;
        app.type_text("text:输入消息，Shift + Enter 换行", "retained-group-row")?;
        app.press("发送消息")?;
        app.wait_for("text:群回执:true:3:Some(Sending):0")?;
        app.press_key("f10")?;
        app.wait_for("text:群回执:true:3:Some(Sent):2")?;
        app.press("发送方式")?;
        app.wait_for("text:当前固定方式，暂不可切换")?;
        app.press_key("ctrl+4")?;
        app.wait_for("text:会话状态未确认：无法更新多会话状态，请检查连接设置。")?;
        assert!(!app.shows("text:当前固定方式，暂不可切换"));
        app.wait_for("text:retained-group-row")?;
        assert!(app.press("发送消息").is_err());
        assert!(app.press("表情").is_err());
        assert!(app.press("发送方式").is_err());
        app.press("会话详情")?;
        app.wait_for("text:置顶")?;
        assert!(app.press("置顶").is_err());
        assert!(app.press("免打扰").is_err());
        assert!(app.press("标为已读").is_err());
        app.press("关闭侧栏")?;
        app.press("检查连接设置")?;
        app.wait_for(
            "text:无法更新连接状态，只能查看上次确认的记录。请退出多会话模式，确认停止后再启用。",
        )?;
        assert!(app.press("新增成员连接（直连）").is_err());
        assert!(app.press("新增成员连接（中继）").is_err());
        app.wait_for("退出多会话模式（断开本机连接）")?;
        app.press("退出多会话模式（断开本机连接）")?;
        app.wait_for("text:尚未连接会话。点击 + 连接成员或进入连接设置。")?;
        Ok(())
    }

    #[test]
    fn formal_activity_parallel_identity_mismatch_and_explicit_clear_freeze_requests()
    -> Result<(), String> {
        for (key, error) in [
            (
                "ctrl+5",
                "text:并行会话成员身份无法确认，请停止并重新连接。",
            ),
            ("ctrl+6", "text:多会话状态已明确清空，等待连接停止确认。"),
            (
                "ctrl+7",
                "text:并行会话成员身份无法确认，请停止并重新连接。",
            ),
        ] {
            let mut app = start_parallel(1440., 900.)?;
            app.press_key(key)?;
            app.wait_for(error)?;
            app.wait_for(
                "text:无法更新连接状态，只能查看上次确认的记录。请退出多会话模式，确认停止后再启用。",
            )?;
            assert!(app.press("新增成员连接（直连）").is_err());
            assert!(app.press("新增成员连接（中继）").is_err());
            assert!(app.press("加入群聊").is_err());
            assert!(app.press("重新加入").is_err());
            app.wait_for("退出多会话模式（断开本机连接）")?;
            app.press("退出多会话模式（断开本机连接）")?;
            app.wait_for("text:尚未连接会话。点击 + 连接成员或进入连接设置。")?;
        }
        Ok(())
    }
}
