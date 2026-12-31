#[cfg(test)]
mod candidate_privacy {
    use super::*;
    use std::time::SystemTime;
    use surreal_ck_peer_transport::transfer::TransferReceipt;

    #[tokio::test]
    async fn privacy_matrix() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let saved = base.join("received.pdf");
        fs::write(&saved, b"synthetic file").unwrap();
        let open = |owner: &str, db: &str, peer: &str| {
            Archive::new(base, owner, Direct::new(db, "local", peer, "inv").unwrap())
        };
        let primary = open("one", "first", "peer");
        let sibling = open("one", "first", "second");
        let other = open("two", "first", "peer");
        let second_workspace = Archive::new(
            base,
            "one",
            Direct::new("second", "remote-local", "peer", "inv").unwrap(),
        );
        for archive in [&primary, &sibling, &other, &second_workspace] {
            assert!(archive.restore().await.unwrap().is_empty());
            archive
                .save(Message {
                    id: archive.direct.message_id(false, 1),
                    mine: false,
                    delivery: Delivery::Sent,
                    text: "receipt38".into(),
                    at: SystemTime::now(),
                })
                .await
                .unwrap();
            archive
                .index(vec![TransferReceipt {
                    id: "a".repeat(32),
                    name: "received.pdf".into(),
                    sent: false,
                    size: 14,
                    at: SystemTime::now(),
                }])
                .await
                .unwrap();
        }
        for (stage, owner, db, peer, expected, total) in [
            ("different", "three", "first", "peer", 0, 0),
            ("workspace", "one", "other", "peer", 0, 0),
            ("return", "one", "first", "peer", 1, 2),
            ("single", "one", "first", "peer", 0, 1),
            ("sibling", "one", "first", "second", 1, 1),
            ("all", "one", "first", "second", 0, 0),
            ("reopen", "one", "first", "peer", 0, 0),
            ("preserved", "two", "first", "peer", 1, 1),
        ] {
            if stage == "single" {
                clear(
                    base,
                    owner,
                    ClearTarget::Conversation(primary.direct.conversation.clone(), "local".into()),
                )
                .unwrap();
            }
            if stage == "all" {
                let reference = base.join("chat/.vault");
                let prior = fs::read(&reference).unwrap();
                clear(base, owner, ClearTarget::Account).unwrap();
                assert!(fs::read(reference).unwrap() == prior);
                assert!(
                    !second_workspace.dir.exists() && !sibling.dir.exists() && other.dir.exists()
                );
                println!("PASS second workspace removed, key reference unchanged");
            }
            let opened = open(owner, db, peer);
            assert_eq!(opened.restore().await.unwrap().len(), expected);
            assert_eq!(
                opened
                    .search(None, "receipt38".into(), None, 10)
                    .await
                    .unwrap()
                    .hits
                    .len(),
                expected
            );
            let page = files::list(
                base.into(),
                owner.into(),
                "local".into(),
                db.into(),
                vec!["peer".into(), "second".into()],
                files::Query {
                    conversation: None,
                    text: "pdf".into(),
                    before: None,
                    limit: 10,
                },
            )
            .await
            .unwrap();
            assert_eq!(page.rows.len(), total);
            if stage == "preserved" {
                assert_eq!(page.rows[0].peer, "peer");
            } else if total == 1 {
                assert_eq!(page.rows[0].peer, "second");
            }
            assert_eq!(fs::read(&saved).unwrap(), b"synthetic file");
            println!("PASS {stage} history/search={expected} files={total} saved file intact");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn guidance_probe() {
        let Some(want) = std::env::var("EXPECT_GUIDANCE").ok() else {
            return;
        };
        let root = tempfile::tempdir().unwrap();
        let error = Vault::load(root.path())
            .err()
            .expect("expected actionable guidance");
        let actual = restore_error(&error);
        println!("GUIDANCE {actual}");
        assert!(actual.contains(&want) && actual.contains("保留"));
        assert!(!root.path().join(".vault").exists());
    }
}
