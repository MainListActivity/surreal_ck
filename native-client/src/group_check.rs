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

    if round == "first" {
        std::fs::write(format!("dir-{k}"), "").unwrap();
        let mut waits = 0;
        while !["a", "b", "c"]
            .iter()
            .all(|r| std::path::Path::new(&format!("dir-{r}")).exists())
        {
            tokio::time::sleep(Duration::from_secs(1)).await;
            waits += 1;
            assert!(waits < 600);
        }
    }
    use parallel::{Request::*, Response, Snapshot};
    let (act, h) = parallel::connect();
    let mut slot = Slot::default();
    dispatch(1, 1, act, Some(&d), &mut slot, &tx).await;
    let mut view = h.updates.clone();
    let mapping: BTreeMap<String, String> = ["a", "b", "c"]
        .into_iter()
        .map(|r| {
            (
                r.to_string(),
                d.view
                    .members
                    .iter()
                    .find(|m| {
                        m.email == env::var(format!("TEST_MEMBER_{r}")).unwrap() && !m.pending
                    })
                    .unwrap()
                    .id
                    .clone(),
            )
        })
        .collect();

    if round == "lookup" {
        for (tag, target) in [
            (
                "direct",
                search::Target::Peer(mapping[if k == "a" { "b" } else { "a" }].clone()),
            ),
            (
                "group",
                search::Target::Group(mapping.values().cloned().collect()),
            ),
        ] {
            let mut before = None;
            let mut count = 0;
            loop {
                let (reply, receive) = oneshot::channel();
                let query = search::Query {
                    target: match &target {
                        search::Target::Peer(p) => search::Target::Peer(p.clone()),
                        search::Target::Group(g) => search::Target::Group(g.clone()),
                    },
                    text: " FiRsT ".into(),
                    before,
                    limit: 2,
                };
                dispatch(1, 1, Action::Search(query, reply), Some(&d), &mut slot, &tx).await;
                let page = match receive.await.unwrap() {
                    Ok(page) => page,
                    Err(e) => panic!("query {e}"),
                };
                for hit in page.hits {
                    let sender = hit.row.text.split('-').nth(2).unwrap();
                    assert_eq!(hit.sender, mapping[sender]);
                    assert_eq!(hit.row.mine, sender == k);
                    println!(
                        "HIT {tag} {} {} {}",
                        page.conversation.as_str(),
                        hit.row.id.as_str(),
                        hit.row.text
                    );
                    count += 1;
                }
                before = page.next;
                if before.is_none() {
                    break;
                }
            }
            assert_eq!(count, if tag == "direct" { 2 } else { 3 });
        }
        shutdown(&mut slot).await.unwrap();
        println!("SEARCH_DONE");
        return;
    }
    let mut lanes = BTreeMap::new();
    for (r, id) in &mapping {
        if r == &k {
            continue;
        }
        let Response::Listening(lane) = h.request(Listen { relay: false }).await.unwrap() else {
            panic!()
        };
        lanes.insert(r.clone(), (lane, id.clone()));
    }
    let mut connected = std::collections::BTreeSet::new();
    let mut retries = 0;
    let mut attempted = None; let mut active = false;
    let mut joined = false;
    let mut sent = false;
    let mut done = false;
    let mut last = String::new();
    let mut setup = false;
    let mut read = false;
    let sync = |s: &str| std::path::PathBuf::from(format!("{round}-{s}"));
    let ready = |s: &str| {
        ["a", "b", "c"]
            .iter()
            .all(|r| sync(&format!("{s}-{r}")).is_file())
    };
    for _ in 0..2350 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let snap: Snapshot = view.borrow_and_update().clone();
        let state = format!(
            "{:?} {:?} {:?}",
            snap.directs
                .iter()
                .map(|(n, c)| (
                    *n,
                    c.listening,
                    c.connected,
                    c.supports_group,
                    c.messages.len(),
                    c.invitations.len(),
                    c.status.clone()
                ))
                .collect::<Vec<_>>(),
            snap.groups
                .values()
                .map(|g| (g.joined.len(), g.ready, g.messages.len()))
                .collect::<Vec<_>>(),
            snap.error
        );
        if state != last {
            println!("STATE {state}");
            last = state;
        }
        if snap.directs.len() != 2 && !done {
            continue;
        }
        if !active
            && let Some((n, _)) = snap
                .directs
                .iter()
                .find(|(_, c)| c.status.starts_with("信令未启用"))
        {
            assert!(retries < 3);
            retries += 1;
            h.request(Close(*n)).await.unwrap();
            let Response::Listening(new) = h.request(Listen { relay: false }).await.unwrap() else {
                panic!()
            };
            lanes.values_mut().find(|(i, _)| i == n).unwrap().0 = new;
            continue;
        }
        if !active && snap.directs.values().all(|c| c.listening) {
            active = true;
            println!("LISTENING");
            std::fs::write(sync(&format!("ready-{k}")), "").unwrap();
        }
        if !ready("ready") {
            continue;
        }
        for (r, (n, id)) in &lanes {
            if done || connected.contains(r) || !snap.directs[n].listening {
                continue;
            }
            if matches!(
                (k.as_str(), r.as_str()),
                ("a", "b") | ("b", "c") | ("c", "a")
            ) {
                h.request(Invite(*n, id.clone())).await.unwrap();
                connected.insert(r.clone());
            } else if let Some((inv, _)) = snap.directs[n]
                .invitations
                .iter()
                .find(|(_, sender)| sender == id)
            {
                if let Some(old) = &attempted {
                    assert_eq!(old,inv);
                    assert!(snap.directs[n].status.contains("尚未提交"));
                    println!("RETRY identical invitation");
                    connected.insert(r.clone());
                } else {attempted = Some(inv.clone());}
                h.request(Accept(*n, inv.clone())).await.unwrap();
            }
        }
        if done && ready("done") {
            println!("DONE");
            break;
        }
        if done
            || !snap
                .directs
                .values()
                .all(|c| c.connected && c.supports_group && c.activity.is_some())
        {
            continue;
        }
        if !joined {
            let Response::Joined(cid) = h
                .request(Join(mapping.values().cloned().collect()))
                .await
                .unwrap()
            else {
                panic!()
            };
            println!("GROUP {}", cid.as_str());
            joined = true;
            continue;
        }
        let Some((cid, g)) = snap.groups.iter().next() else {
            continue;
        };
        if !g.ready || g.activity.is_none() {
            continue;
        }
        let ga = g.activity.as_ref().unwrap();
        let b = &snap.directs[&lanes[if k == "a" { "b" } else { "a" }].0];
        let (target, pref) = if k == "a" {
            (
                b.conversation.clone().unwrap(),
                b.activity.as_ref().unwrap(),
            )
        } else {
            (cid.clone(), ga)
        };
        let mark = |s: &str| std::fs::write(sync(&format!("{s}-{k}")), "").unwrap();
        use crate::collaboration::Change as Setting;
        let first = round == "first";
        let enabled = k != "c" && first;
        let base = if k == "c" { 2 } else { 3 };
        if !setup {
            println!(
                "BASE {} {} {} {} {}",
                snap.unread_total(),
                snap.badge_total(),
                pref.pinned,
                pref.muted,
                ga.unread
            );
            assert!(
                ga.reminder().is_none()
                    && snap.directs.values().all(|p| p
                        .activity
                        .as_ref()
                        .unwrap()
                        .reminder()
                        .is_none())
            );
            assert_eq!(snap.unread_total(), if first { 0 } else { base });
            if !first {
                assert_eq!(snap.badge_total(), if k == "b" { 1 } else { 2 });
                if k != "c" {
                    assert!(pref.pinned && pref.muted && snap.ordered().first() == Some(&target))
                }
            }
            if k != "c" {
                h.request(Change(target.clone(), Setting::Pin(enabled)))
                    .await
                    .unwrap();
                h.request(Change(target.clone(), Setting::Mute(enabled)))
                    .await
                    .unwrap();
            }
            setup = true;
            continue;
        }
        if pref.pinned != enabled || pref.muted != enabled {
            continue;
        }
        if enabled {
            assert_eq!(snap.ordered().first(), Some(&target))
        }
        if !sent {
            mark("setup");
            if !ready("setup") {
                continue;
            }
            for (r, (n, _)) in &lanes {
                h.request(Send(
                    snap.directs[n].conversation.clone().unwrap(),
                    format!("direct-{round}-{k}-{r}"),
                ))
                .await
                .unwrap();
            }
            h.request(Send(cid.clone(), format!("group-{round}-{k}")))
                .await
                .unwrap();
            sent = true;
            continue;
        }
        if !snap.directs.values().all(|c| {
            c.messages
                .iter()
                .filter(|m| m.text.contains(&round) && m.delivery == Delivery::Sent)
                .count()
                == 2
        }) || g
            .messages
            .iter()
            .filter(|m| m.row.text.contains(&round) && m.row.delivery == Delivery::Sent)
            .count()
            != 3
        {
            continue;
        }
        if !read {
            let unread = if first { 4 } else { 4 + base };
            println!(
                "COUNTS {} {} group={} pinned={} muted={} reminder={}",
                snap.unread_total(),
                snap.badge_total(),
                ga.unread,
                pref.pinned,
                pref.muted,
                pref.reminder().is_some()
            );
            assert_eq!(snap.unread_total(), unread);
            assert_eq!(
                snap.badge_total(),
                if enabled {
                    if k == "a" { 3 } else { 2 }
                } else {
                    unread
                }
            );
            assert_eq!(pref.reminder().is_none(), enabled);
            for (r, (n, _)) in &lanes {
                let c = &snap.directs[n];
                let activity = c.activity.as_ref().unwrap();
                assert_eq!(
                    activity.reminder().is_none(),
                    enabled && k == "a" && r == "b"
                );
                for m in &c.messages {
                    println!(
                        "DIRECT {r} {} {} {}",
                        c.conversation.as_ref().unwrap().as_str(),
                        m.id.as_str(),
                        m.text
                    )
                }
                if !first || r == "c" {
                    h.request(Change(
                        c.conversation.clone().unwrap(),
                        Setting::ReadThrough(activity.latest.clone().unwrap()),
                    ))
                    .await
                    .unwrap();
                }
            }
            for m in &g.messages {
                println!(
                    "GROUPROW {} {} {}",
                    m.row.id.as_str(),
                    m.row.text,
                    m.confirmed.len()
                )
            }
            if !first || k == "c" {
                h.request(Change(
                    cid.clone(),
                    Setting::ReadThrough(ga.latest.clone().unwrap()),
                ))
                .await
                .unwrap();
            }
            read = true;
            continue;
        }
        if snap.unread_total() == if first { base } else { 0 } {
            println!("READ {} {}", snap.unread_total(), snap.badge_total());
            mark("done");
            done = true;
        }
    }
    assert!(done);
    if k=="c" {
        std::fs::write("exit-c", "").unwrap();
    } else {
        while !std::path::Path::new("exit-c").exists(){ tokio::time::sleep(Duration::from_millis(25)).await; }
        let now=std::time::Instant::now();
        loop {
            let v=view.borrow_and_update().clone();
            if !v.directs[&lanes["c"].0].connected && v.groups.values().all(|g|!g.ready) {
                println!("OFFLINE group unavailable after {} ms", now.elapsed().as_millis());
                break;
            }
            assert!(now.elapsed().as_secs()<90);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert!(!view.borrow().directs[&lanes["c"].0].connected);
    }
    let result=shutdown(&mut slot).await;
    let v=h.updates.borrow();
    assert!(v.groups.is_empty() && v.directs.is_empty());
    println!("CLEARED close_ok={} reset={}",result.is_ok(),result.is_err_and(|e|e.contains("non-Established")));
    assert_eq!(v.unread_total(), 0);
}
