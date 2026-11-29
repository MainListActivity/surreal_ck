//! 更新门禁的 Headless 行为测试：失败后「重新检查更新」必须可点并真实重检。
//!
//! 这些测试在 crate 内（而不是 `tests/`），因为它们要注入可控的更新来源；
//! 生产构建没有这个入口，`startup::source()` 恒为编译时固化的信任配置。
use crate::startup::{self, Event};
use nsh_engine::{EngineConfig, Root};
use nsh_testing::Headless;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// 协作空间首屏文案：门禁未放行时不应出现。
const COLLABORATION: &str = "搜索成员或消息";
/// 串行化：更新来源是进程级注入，两个用例不能同时替换它。
static GATE_LOCK: Mutex<()> = Mutex::new(());
fn serial() -> MutexGuard<'static, ()> {
    GATE_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

/// 只报失败的更新来源：每次调用都算一次真实检查，并在提示里带上序号。
///
/// 失败终态之后事件通道**保持打开**（工作线程尚未退出）：可点状态必须由终态
/// 事件本身决定，不能依赖「通道关闭」这种间接条件，否则断网时按钮一直是禁用的。
fn failing_source(counter: Arc<AtomicUsize>) -> startup::test_source::Fake {
    Arc::new(move || {
        let attempt = counter.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = async_channel::bounded(4);
        std::thread::spawn(move || {
            let _ = tx.send_blocking(Event::Status("正在验证最新版本…".into()));
            let _ = tx.send_blocking(Event::Failed {
                reason: "无法连接更新服务，未能获取可信更新策略。".into(),
                hint: format!("第{attempt}次检查：请检查网络连接后点击「重新检查更新」。"),
            });
            std::mem::forget(tx); // 通道保持打开：终态已到达，但通道还没关闭
        });
        rx
    })
}

/// 第 n 次检查的提示全文（界面按整句显示与查找）。
fn attempt_hint(attempt: usize) -> String {
    format!("第{attempt}次检查：请检查网络连接后点击「重新检查更新」。")
}

fn gate() -> Headless {
    Headless::start(EngineConfig::new(Root::of::<crate::App>())).unwrap()
}

/// 断网时门禁保持锁定，但「重新检查更新」可点且真的重新发起检查。
#[test]
fn blocked_network_unavailable_keeps_retry_clickable_and_rechecks() -> Result<(), String> {
    let _guard = serial();
    let counter = Arc::new(AtomicUsize::new(0));
    startup::test_source::set(Some(failing_source(counter.clone())));
    let mut app = gate();
    app.wait_for("无法连接更新服务，未能获取可信更新策略。")?;
    app.wait_for(&attempt_hint(1))?;
    // 失败原因已脱敏：不再显示内部调试串，也不含地址或密钥。
    assert!(!app.shows("Security(NetworkUnavailable)"));
    assert!(!app.shows("NetworkUnavailable"));
    assert!(!app.shows("http"));
    // 重试按钮可点，并且真的重新发起了一次更新检查。
    app.press("重新检查更新")?;
    app.wait_for(&attempt_hint(2))?;
    assert_eq!(
        counter.load(Ordering::SeqCst),
        2,
        "点击「重新检查更新」必须真实重新发起检查"
    );
    // 强制签名门禁未被绕过：没有校验通过就不进入协作空间。
    assert!(!app.shows(COLLABORATION));
    assert!(!app.shows("更新验证完成。"));
    Ok(())
}

/// 检查进行中必须禁用重试按钮，避免重复发起。
#[test]
fn retry_is_disabled_while_the_check_is_running() -> Result<(), String> {
    let _guard = serial();
    let (tx, rx) = async_channel::bounded(4);
    let _ = tx.send_blocking(Event::Status("正在验证最新版本…".into()));
    std::mem::forget(tx); // 保持通道打开：这次检查还没结束
    startup::test_source::set(Some(Arc::new(move || rx.clone())));
    let mut app = gate();
    app.wait_for("正在验证最新版本…")?;
    assert!(
        app.press("重新检查更新").is_err(),
        "检查进行中必须禁用「重新检查更新」防重入"
    );
    assert!(!app.shows(COLLABORATION));
    Ok(())
}

/// 检查意外中断（没有终态事件）时同样保持锁定，并允许重新检查。
#[test]
fn interrupted_check_stays_locked_and_allows_retry() -> Result<(), String> {
    let _guard = serial();
    let (tx, rx) = async_channel::bounded(4);
    drop(tx); // 立刻关闭：没有终态事件
    startup::test_source::set(Some(Arc::new(move || rx.clone())));
    let mut app = gate();
    app.wait_for("更新检查意外中断，应用保持锁定。")?;
    app.press("重新检查更新")?;
    assert!(!app.shows(COLLABORATION));
    Ok(())
}
