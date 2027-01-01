fn qa_slug(slug: &str) -> &'static str {
    match slug {
        "jiji-016-intel38-a" => "A",
        "jiji-016-intel38-c" => "C",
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
    if chat.messages.iter().any(|m| m.mine && m.text == "763421")
        && chat.messages.iter().any(|m| !m.mine && m.text == "825631")
        || chat.messages.iter().any(|m| m.mine && m.text == "825631")
            && chat.messages.iter().any(|m| !m.mine && m.text == "763421")
    {
        eprintln!("QA38 pair");
    }
}
pub(super) fn qa_start(state: Signal<IdentityViewState>, sender: async_channel::Sender<Command>) {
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
                let slug = format!("jiji-016-intel38-{}", command.to_ascii_lowercase());
                if let Some(id) = v.begin_switch(&slug) {
                    state.set(v);
                    let _ = sender.try_send(Command::Switch(id, slug));
                }
                continue;
            }
            if v.directory.selected_slug.as_deref().map(qa_slug) != Some("A")
                || v.directory.chat_members.len() != 2
            {
                continue;
            }
            let action = match command.as_str() {
                "listen" => Action::EnableRelay,
                "invite" => {
                    let Some(m) = v
                        .directory
                        .chat_members
                        .iter()
                        .find(|m| m.id != v.chat.member_id && !m.pending)
                    else {
                        continue;
                    };
                    Action::Invite(m.id.clone())
                }
                "accept" if v.chat.invitations.len() == 1 => {
                    Action::Accept(v.chat.invitations[0].id.clone())
                }
                "send-a" | "send-c" => {
                    v.chat.draft = if command == "send-a" {
                        "763421"
                    } else {
                        "825631"
                    }
                    .to_string();
                    state.set(v);
                    submit_message(state, &sender, None);
                    continue;
                }
                "search" | "miss" => {
                    let Some(direct) = v.chat.direct.as_ref() else {
                        continue;
                    };
                    let (reply, read) = oneshot::channel();
                    let miss = command == "miss";
                    let q = search::Query {
                        target: search::Target::Peer(direct.peer.clone()),
                        text: if miss { "980135" } else { "7634" }.to_string(),
                        before: None,
                        limit: 20,
                    };
                    send_action(state, &sender, Action::Search(q, reply));
                    match read.await {
                        Ok(Ok(page)) if miss && page.hits.is_empty() => eprintln!("QA38 miss"),
                        Ok(Ok(page))
                            if !miss
                                && page.hits.len() == 1
                                && page.hits[0].row.text == "763421"
                                && !page.hits[0].row.mine =>
                        {
                            eprintln!("QA38 hit")
                        }
                        _ => eprintln!("QA38 search_failed"),
                    }
                    continue;
                }
                _ => continue,
            };
            send_action(state, &sender, action);
        }
    });
}
