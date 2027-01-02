fn qa_slug(slug: &str) -> &'static str {
    match slug {
        "jiji-016-group38-a" => "A",
        "jiji-016-group38-c" => "C",
        "jiji-016-group38-b" => "B",
        _ => "other",
    }
}
pub(super) fn qa_watch(s: &IdentityViewState) {
    if std::env::var_os("JIJI_QA38").is_none() {
        return;
    }
    let chat = &s.chat;
    let scope = s
        .directory
        .selected_slug
        .as_deref()
        .map(qa_slug)
        .unwrap_or("none");
    eprintln!(
        "QA38 state {scope} {:?} {} {}",
        chat.phase,
        chat.invitations.len(),
        chat.messages.len()
    );
}
pub(super) fn qa_start(
    state: Signal<IdentityViewState>,
    sender: async_channel::Sender<Command>,
    group: GroupController,
) {
    if std::env::var("JIJI_QA38").as_deref() != Ok("isolated") {
        return;
    }
    let (tx, rx) = async_channel::bounded::<String>(1);
    std::thread::spawn(move || {
        for cmd in std::io::stdin().lines().map_while(Result::ok) {
            if tx.send_blocking(cmd).is_err() {
                break;
            }
        }
    });
    spawn(async move {
        eprintln!("QA38 started");
        let mut seen = std::collections::HashSet::new();

        while let Ok(command) = rx.recv().await {
            let mut v = state.get_untracked();
            if command == "login" && !v.signed_in {
                let id = v.begin_login();
                state.set(v);
                let _ = sender.try_send(Command::Login(id));
                continue;
            }
            if !v.signed_in || v.phase != Phase::Ready {
                continue;
            }
            if matches!(command.as_str(), "A" | "C") {
                let slug = format!("jiji-016-group38-{}", command.to_ascii_lowercase());
                if let Some(id) = v.begin_switch(&slug) {
                    state.set(v);
                    let _ = sender.try_send(Command::Switch(id, slug));
                }
                continue;
            }
            if v.directory.selected_slug.as_deref().map(qa_slug) != Some("A") {
                continue;
            }
            if command.contains(':') {
                group.qa_step(&command);
                continue;
            }
            if command != "echo" || std::env::var("JIJI_MODE").as_deref() != Ok("echo") {
                continue;
            }
            let Some(a) = v
                .directory
                .members
                .iter()
                .find(|m| !m.pending && m.email == "qa-jiji-016-group38-a@qa.maplayer.top")
            else {
                continue;
            };
            let Some(b) = v
                .directory
                .members
                .iter()
                .find(|m| !m.pending && m.email == "qa-jiji-016-group38-b@qa.maplayer.top")
            else {
                continue;
            };
            let chat = &v.chat;

            match chat.phase {
                ChatPhase::Off => send_action(state, &sender, Action::EnableRelay),
                ChatPhase::Listening if chat.member_id == b.id && !chat.busy => {
                    if let Some(i) = chat.invitations.iter().find(|i| i.sender == a.id) {
                        send_action(state, &sender, Action::Accept(i.id.clone()));
                    }
                }
                ChatPhase::Connected
                    if chat.member_id == b.id
                        && chat.direct.as_ref().is_some_and(|d| d.peer == a.id) =>
                {
                    // A fresh runner has no old history. Retain IDs over all reconnects.
                    if !chat.busy
                        && chat
                            .messages
                            .iter()
                            .any(|m| !m.mine && seen.insert(m.id.clone()))
                    {
                        v.chat.draft = "吉吉验收对端已收到消息。".into();
                        state.set(v);
                        submit_message(state, &sender, None);
                    }
                }
                _ => {}
            }
        }
    });
}
