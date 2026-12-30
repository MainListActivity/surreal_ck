#[ignore]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timings38() {
    use std::{
        io::Write,
        process::{Command, Stdio},
        time::Instant,
    };
    let (tx, rx) = async_channel::bounded(16);
    let login = tokio::spawn(login_directory(1, tx));
    let (_, Event::OpenBrowser(url)) = tokio::time::timeout(Duration::from_secs(50), rx.recv())
        .await
        .unwrap()
        .unwrap()
    else {
        panic!()
    };
    let t = Instant::now();
    let mut child = Command::new("node")
        .arg("timing.cjs")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(url.as_bytes())
        .unwrap();
    assert!(child.wait().unwrap().success());
    eprintln!("TIMING browser {:?}", t.elapsed());
    let dir = login.await.unwrap().unwrap();
    let ws = std::env::var("TEST_WORKSPACE").unwrap();
    let d = switch_directory(dir.session.clone(), ws.clone())
        .await
        .unwrap();
    let recipient = std::env::var("TEST_RECIPIENT").unwrap();
    let member = d
        .view
        .members
        .iter()
        .find(|m| m.email == recipient && !m.pending)
        .unwrap();
    let s = d.collaboration.unwrap();
    let mut channel = None;
    for _ in 0..3 {
        let t = Instant::now();
        let check = connection(s.clone(), &ws).await;
        eprintln!("TIMING preflight ok={} {:?}", check.is_ok(), t.elapsed());
        channel = check.ok();
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let c = channel.unwrap();
    let t = Instant::now();
    let route = chat_route(&s, false).await.unwrap();
    eprintln!("TIMING route {:?}", t.elapsed());
    let t = Instant::now();
    let (peer, events) = EnterprisePeer::invite_via(c, &member.id, route)
        .await
        .unwrap();
    eprintln!("TIMING invited {:?}", t.elapsed());
    drop(events);
    let outcome = peer.close().await.unwrap();
    eprintln!(
        "TIMING end local={} remote={}",
        outcome.local_closed,
        outcome.remote_end_error.is_none()
    );
}
