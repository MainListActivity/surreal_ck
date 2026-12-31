#[tokio::test]
async fn mac_system_grant_retry() {
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let direct = Direct::new("fixture", "a", "b", "inv").unwrap();
    let store = Archive::new(root, "test", direct.clone());
    fs::create_dir_all(&store.dir).unwrap();
    let reference = root.join("chat/.vault");
    fs::write(&reference, "d".repeat(64)).unwrap();
    let row = Message {
        id: direct.message_id(false, 1),
        mine: false,
        delivery: Delivery::Sent,
        text: "synthetic38".into(),
        at: std::time::SystemTime::now(),
    };
    let path = store.dir.join(format!("{}.json", row.id.as_str()));
    let mut child = Command::new(std::env::var("FIXTURE").unwrap())
        .arg(&path)
        .arg(aad(&path).unwrap())
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&(1, &row)).unwrap())
        .unwrap();
    assert!(child.wait().unwrap().success());
    let sealed = fs::read(&path).unwrap();
    assert!(sealed.starts_with(b"JJH2"));
    println!("READY deny");
    assert_eq!(
        store.restore().await.err().unwrap().kind(),
        io::ErrorKind::PermissionDenied
    );
    assert!(
        sealed == fs::read(&path).unwrap()
            && fs::read(&reference).unwrap() == "d".repeat(64).as_bytes()
    );
    println!("PASS denied original unchanged");
    println!("READY allow");
    let retry = Archive::new(root, "test", direct);
    assert_eq!(retry.restore().await.unwrap(), vec![row]);
    assert_eq!(
        retry
            .search(None, "synthetic38".into(), None, 10)
            .await
            .unwrap()
            .hits
            .len(),
        1
    );
    assert!(sealed == fs::read(&path).unwrap());
    println!("PASS allowed existing row restored and searchable");
}
