pub async fn verify_reopen(root: String, n: u64) {
    use collaboration::{Direct, history::Archive};
    use first_screen::{Delivery, Message};
    let direct = Direct::new("test", "a", "b", "invitation").unwrap();
    let archive = Archive::new(std::path::Path::new(&root), "owner", direct.clone());
    let old = archive.restore().await.unwrap();
    assert_eq!(old.len() as u64, n - 1);
    for seq in 1..n {
        assert!(
            old.iter().any(|row| row.text == format!("synthetic-{seq}")
                && row.id == direct.message_id(false, seq))
        );
    }
    let hits = archive
        .search(None, "synthetic".into(), None, 10)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), old.len());
    archive
        .save(Message {
            id: direct.message_id(false, n),
            mine: false,
            delivery: Delivery::Sent,
            text: format!("synthetic-{n}"),
            at: std::time::SystemTime::now(),
        })
        .await
        .unwrap();
    println!(
        "PASS build {n} restored and searched {} rows without interaction, wrote one",
        old.len()
    );
}
