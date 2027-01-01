#[test]
fn mac_keychain_upgrade_probe() {
    use super::{Archive, Delivery, Direct, Message};
    use std::time::{Duration, UNIX_EPOCH};
    let direct = Direct::new("test", "local", "peer", "invitation").unwrap();
    let root = std::path::PathBuf::from(std::env::var_os("QA_ROOT").unwrap());
    let archive = Archive::new(&root, "synthetic-owner", direct.clone());
    let mode = std::env::var("QA_DECISION").unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let start=std::time::Instant::now();
        let result=archive.restore().await;
        if mode=="deny" || mode=="timeout" {
            let error=result.err().expect("expected failure");
            let message=restore_error(&error);
            assert!(message.contains("保留") && message.contains("重新连接"));
            assert!(message.contains(if mode=="deny" {"授权"} else {"超时"}));
            println!("SIMULATED {mode}: {message}");
            return;
        }
        let rows=result.unwrap();
        if mode=="seed" {
            assert!(rows.is_empty());
            for i in 1..=2 {
                archive.save(Message{id:direct.message_id(i==2,i),mine:i==2,
                    text:format!("upgrade-check-{i}"),delivery:Delivery::Sent,
                    at:UNIX_EPOCH+Duration::from_secs(i)}).await.unwrap();
            }
            println!("REAL KEYCHAIN: wrote two rows");
            return;
        }
        if mode=="delay" {assert!(start.elapsed()>=Duration::from_secs(21));}
        assert_eq!(rows.len(),2);
        let hits=archive.search(None,"upgrade-check".into(),None,10).await.unwrap().hits;
        assert_eq!(hits.len(),2);
        for i in 1..=2 {
            let check=|r:&Message| r.id==direct.message_id(i==2,i) && r.mine==(i==2)
                && r.text==format!("upgrade-check-{i}") && r.at==UNIX_EPOCH+Duration::from_secs(i);
            assert!(rows.iter().any(check) && hits.iter().any(|h|check(&h.row)));
        }
        println!("REAL KEYCHAIN {mode}: restored and searched 2/2, direction/time/id match, elapsed {:?}",start.elapsed());
    });
}
