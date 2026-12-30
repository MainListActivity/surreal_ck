#[ignore]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_pair_endpoint() {
    use std::{
        env,
        io::Write,
        process::{Command, Stdio},
    };
    let k = env::var("ROLE").unwrap();
    let round = env::var("ROUND").unwrap();
    let (tx, rx) = async_channel::bounded::<(u64, Event)>(128);
    let login = tokio::spawn(login_directory(1, tx.clone()));
    let (_, Event::OpenBrowser(url)) = tokio::time::timeout(Duration::from_secs(45), rx.recv())
        .await
        .unwrap()
        .unwrap()
    else {
        panic!()
    };
    let mut child = Command::new("node")
        .args(["login.cjs", &k])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(url.as_bytes())
        .unwrap();
    let dir = login.await.unwrap().unwrap();
    println!("LOGIN");
    let _ = child.wait();
    let workspace = env::var("TEST_WORKSPACE").unwrap();
    let d = if dir.view.selected_slug.as_ref() == Some(&workspace) && dir.collaboration.is_some() {
        dir
    } else {
        let mut count = 0;
        loop {
            count += 1;
            match switch_directory(dir.session.clone(), workspace.clone()).await {
                Ok(x) if x.collaboration.is_some() => break x,
                _ if count < 4 => println!("retry workspace"),
                _ => panic!("switch unavailable"),
            }
        }
    };
    println!("DIRECTORY");

    if round == "index" {
        let mut slot = Slot::default();
        let mut before = None;
        let mut count = 0;
        let mut tries = 0;
        loop {
            let (reply, receive) = oneshot::channel();
            let query = files::Query {
                conversation: None,
                text: " TEST- ".into(),
                before: before.clone(),
                limit: 2,
            };
            dispatch(1, 1, Action::Files(query, reply), Some(&d), &mut slot, &tx).await;
            let page = match receive.await.unwrap() {
                Ok(page) => page,
                Err(e) if tries < 3 => {
                    tries += 1;
                    println!("retry query {e}");
                    continue;
                }
                Err(e) => panic!("query {e}"),
            };
            for row in page.rows {
                println!(
                    "FILE {} {} {} {} {} {}",
                    row.conversation.as_str(),
                    row.id,
                    row.transfer_id,
                    row.sent,
                    row.name,
                    row.size
                );
                count += 1;
            }
            before = page.next;
            if before.is_none() {
                break;
            }
        }
        println!("RESULT {count}");
        return;
    }
    let other = env::var("PEER_ROLE").unwrap();
    let peer = d
        .view
        .chat_members
        .iter()
        .find(|p| {
            d.view.members.iter().any(|m| {
                m.id == p.id
                    && m.email == env::var(format!("TEST_MEMBER_{other}")).unwrap()
                    && !m.pending
            })
        })
        .unwrap()
        .clone();
    let mut v = ViewState::default();
    let g = v.enable().unwrap();
    let mut slot = Slot::default();
    dispatch(1, g, Action::Enable, Some(&d), &mut slot, &tx).await;
    let mut tools = vec![];
    let mut started = false;

    loop {
        let (_, ev) = tokio::time::timeout(Duration::from_secs(160), rx.recv())
            .await
            .unwrap()
            .unwrap();
        if let Event::FileTools(_, handle, mut notices) = ev {
            let cid = v.conversation_id().unwrap();
            println!("OPEN {}", cid.as_str());
            let name = format!("test-{round}-{k}.bin");
            let path = env::current_dir().unwrap().join(&name);
            let data = vec![k.as_bytes()[0]; 32779];
            std::fs::write(&path, data).unwrap();
            let mut send = k == "a";
            let mut done = 0;
            while done < 2 {
                if send {
                    let id = handle.offer_confirmed(path.clone()).await.result.unwrap();
                    println!("OFFER {id} {name}");
                    send = false;
                }
                let notice = tokio::time::timeout(Duration::from_secs(80), notices.recv())
                    .await
                    .unwrap()
                    .unwrap();
                use surreal_ck_peer_transport::transfer::Event as F;
                match notice.event {
                    F::Offer { id, name, size } => {
                        assert_eq!(name, format!("test-{round}-{other}.bin"));
                        assert_eq!(size, 32779);
                        let dest = env::current_dir()
                            .unwrap()
                            .join(format!("saved-{round}-{k}.bin"));
                        handle.accept_confirmed(id, dest).await.result.unwrap();
                    }
                    F::Completed { id, destination } => {
                        if let Some(dest) = &destination {
                            assert_eq!(
                                std::fs::read(dest).unwrap(),
                                vec![other.as_bytes()[0]; 32779]
                            );
                            if k != "a" && done == 0 {
                                tokio::time::sleep(Duration::from_secs(2)).await;
                                send = true;
                            }
                        }
                        println!("ACK {id} {}", destination.is_none());
                        done += 1;
                    }
                    F::Progress { .. } => {}
                    _ => panic!("file not completed"),
                }
            }
            println!("DONE");
            tokio::time::sleep(Duration::from_secs(if k == "a" { 5 } else { 3 })).await;
            break;
        }
        let Event::Chat(generation, u) = ev else {
            tools.push(ev);
            continue;
        };
        if let Update::Stopped(msg, _) = &u {
            panic!("stopped {msg}")
        }
        v.apply(generation, u);
        if !started && v.can_choose() {
            if k == "a" || v.invitations.iter().any(|i| i.sender == peer.id) {
                v.select_peer(peer.clone());
                v.busy = true;
                started = true;
                let act = if k == "a" {
                    Action::Invite(peer.id.clone())
                } else {
                    Action::Accept(
                        v.invitations
                            .iter()
                            .find(|i| i.sender == peer.id)
                            .unwrap()
                            .id
                            .clone(),
                    )
                };
                dispatch(1, g, act, Some(&d), &mut slot, &tx).await;
            } else {
                println!("LISTENING")
            }
        }
    }
    shutdown(&mut slot).await.unwrap();
}
