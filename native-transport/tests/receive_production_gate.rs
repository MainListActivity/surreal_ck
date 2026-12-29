//! 集成测试链接非cfg(test)的生产library，检查真实接收能力和无覆盖约束。
#[test]
fn production_receive_capability_matches_native_backends() {
    assert_eq!(
        surreal_ck_peer_transport::transfer::receive_supported(),
        cfg!(any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "windows"
        ))
    );
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[tokio::test]
async fn production_accept_preserves_existing_file() {
    use sha2::{Digest, Sha256};
    use std::{sync::Arc, time::Duration};
    use surreal_ck_peer_transport::{
        chat::Chat,
        transfer::{Event, Transfer},
        Route,
    };
    use tokio::sync::mpsc;

    let (chat, chat_events) = Chat::new(true, Route::Direct, vec![]).await.unwrap();
    let chat = Arc::new(chat);
    let (events_tx, mut events) = mpsc::channel(8);
    let transfer = Transfer::new(chat.clone(), events_tx);
    // 真实协议OFFER，测试生产接收路径，不需要网络成功或调用私有测试后端。
    let id = [0x42; 16];
    let name = b"gate.bin";
    let mut offer = b"CKF1".to_vec();
    offer.push(1);
    offer.extend(id);
    offer.extend(0u64.to_be_bytes());
    offer.extend(Sha256::digest(b""));
    offer.extend((name.len() as u16).to_be_bytes());
    offer.extend(name);
    transfer.handle_binary(&offer).await.unwrap();
    let Event::Offer { id, .. } = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .unwrap()
        .unwrap()
    else {
        panic!("expected a pending offer");
    };
    let directory = std::env::temp_dir();
    // macOS 的 /var 是符号链接，模拟文件选择器返回的真实目录。
    #[cfg(target_os = "macos")]
    let directory = directory.canonicalize().unwrap();
    let target = directory.join(format!(
        "surreal-production-existing-{}-{}.bin",
        std::process::id(),
        id
    ));
    std::fs::File::create_new(&target).unwrap();
    std::fs::write(&target, b"preserve me").unwrap();
    let result = transfer.accept(&id, target.clone()).await;
    assert_eq!(std::fs::read(&target).unwrap(), b"preserve me");
    std::fs::remove_file(target).unwrap();
    let error = result.unwrap_err();
    assert!(error.contains("destination already exists"), "{error}");
    transfer.shutdown().await.unwrap();
    drop(chat_events);
    chat.close().await.unwrap();
}
