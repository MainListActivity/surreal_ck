use nsh_base::theme;
use nsh_core::prelude::*;

use crate::{collaboration, lang, startup, ui};
use startup::{Diagnostic, Event, Text};

const CHECKING: Text = Text::new("正在验证更新…", "Verifying updates…");

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Checking(Text),
    Blocked(Diagnostic),
    Ready,
}

impl State {
    fn can_retry(self) -> bool {
        matches!(self, Self::Blocked(_))
    }

    fn reason(self, english: bool) -> &'static str {
        match self {
            Self::Checking(reason) => reason.get(english),
            Self::Blocked(diagnostic) => diagnostic.reason_for(english),
            Self::Ready => "",
        }
    }
}

pub(super) fn mount(
    start: impl Fn() -> async_channel::Receiver<Event> + Copy + 'static,
) -> impl IntoElement {
    let state = signal(State::Checking(CHECKING));
    let viewport_height = signal(0.0_f32);
    check_update(state, start);

    view()
        .flex_1()
        .child(when(
            move || state.get() != State::Ready,
            move || {
                view()
                    .flex_1()
                    .p_safe_area()
                    .bg(move || theme().background)
                    .text_color(move || theme().foreground)
                    .child(
                        scroll()
                            .test_id("update-scroll")
                            .flex_1()
                            .on_layout(move |bounds: &Bounds<Points>| {
                                let height = bounds.size.height.0;
                                if viewport_height.get_untracked() != height {
                                    viewport_height.set(height);
                                }
                            })
                            .child(
                                view()
                                    // 矮窗口中让内容自然撑开并可滚动。
                                    .min_h(move || px(viewport_height.get()))
                                    .p_4()
                                    .justify_center()
                                    .items_center()
                                    .gap_4()
                                    .child(ui::brand_mark(64.))
                                    .child(text(lang::label("吉吉 · 安全更新", "Jiji · Secure update")).text_size(px(24.0)))
                                    .child(text(move || state.get().reason(lang::english())))
                                    .child(when(
                                        move || state.get().can_retry(),
                                        move || {
                                            text(move || match state.get() {
                                                State::Blocked(diagnostic) => diagnostic.hint_for(lang::english()),
                                                _ => "",
                                            })
                                            .text_color(move || theme().muted_foreground)
                                        },
                                    ))
                                    .child(ui::reactive_action(
                                        lang::label("重新检查更新", "Check again"),
                                        move || !state.get().can_retry(),
                                        move || {
                                            if state.get_untracked().can_retry() {
                                                check_update(state, start);
                                            }
                                        },
                                    ))
                                    .child(
                                        text(lang::label("更新完成前不可进入协作空间。", "You can’t enter the workspace until the update is complete."))
                                            .text_color(move || theme().muted_foreground),
                                    ),
                            ),
                    )
            },
        ))
        .child(when(move || state.get() == State::Ready, collaboration))
}

fn check_update(state: Signal<State>, start: impl FnOnce() -> async_channel::Receiver<Event>) {
    state.set(State::Checking(CHECKING));
    let events = start();
    spawn(async move {
        let terminal = loop {
            match events.recv().await {
                Ok(Event::Progress(text)) => state.set(State::Checking(text)),
                Ok(Event::Blocked(diagnostic)) => break State::Blocked(diagnostic),
                Ok(Event::Ready) => break State::Ready,
                Err(_) => break State::Blocked(Diagnostic::INTERRUPTED),
            }
        };
        // 失败提示和按钮从同一个终态更新，发送端仍存在时也能重试。
        state.set(terminal);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::{EngineConfig, Root};
    use nsh_testing::Headless;
    use surreal_ck_native_updater::{UpdateError, runtime::RuntimeError};

    #[component]
    fn RetryFixture() -> impl IntoElement {
        build_retry_fixture(false)
    }

    #[component]
    fn EnglishRetryFixture() -> impl IntoElement {
        build_retry_fixture(true)
    }

    fn build_retry_fixture(english: bool) -> impl IntoElement {
        lang::current().set(english);
        let sender = stored(None::<async_channel::Sender<Event>>);
        let attempts = signal(0);
        view()
            .flex_1()
            .child(mount(move || {
                let (tx, rx) = async_channel::bounded(2);
                sender.replace(Some(tx));
                attempts.update(|count| *count += 1);
                rx
            }))
            .child(text(move || {
                if english {
                    format!("Attempts: {}", attempts.get())
                } else {
                    format!("尝试次数：{}", attempts.get())
                }
            }))
            .child(
                nsh_base::button()
                    .on_press(move || {
                        let failure = if attempts.get_untracked() == 1 {
                            UpdateError::NetworkUnavailable
                        } else {
                            UpdateError::InvalidSignature
                        };
                        // 模拟终态已到达、发送端仍在清理的时序。
                        sender
                            .get()
                            .unwrap()
                            .try_send(Event::Blocked(RuntimeError::Security(failure).into()))
                            .unwrap();
                    })
                    .child(text(lang::label("结束本次检查", "Finish this check"))),
            )
            .child(
                nsh_base::button()
                    .on_press(move || drop(sender.replace(None)))
                    .child(text(lang::label("中断更新线程", "Interrupt update thread"))),
            )
    }

    #[test]
    fn blocked_attempts_allow_real_retry_without_unlocking() -> Result<(), String> {
        let mut app =
            Headless::start(crate::lang::test_chinese_config(Root::of::<RetryFixture>())).unwrap();
        let retry = "role:button[重新检查更新]";
        app.wait_for(CHECKING.get(false))?;
        for (index, reason) in ["无法连接更新服务。", "更新策略签名验证失败。"]
            .into_iter()
            .enumerate()
        {
            app.wait_for(&format!("尝试次数：{}", index + 1))?;
            assert!(!app.screen().enabled(retry)?);
            assert!(app.press(retry).is_err());
            app.press("结束本次检查")?;
            app.wait_for(reason)?;
            if index == 0 {
                app.wait_for("请检查网络、DNS 或代理设置，恢复连接后重试，也可稍后再试。")?;
            }
            assert!(app.screen().enabled(retry)?);
            assert!(!app.shows("搜索成员或消息"));
            assert!(app.shows("更新完成前不可进入协作空间。"));
            app.press(retry)?;
            app.wait_for(CHECKING.get(false))?;
        }
        app.wait_for("尝试次数：3")?;
        app.press("中断更新线程")?;
        app.wait_for("更新检查意外停止。")?;
        assert!(app.screen().enabled(retry)?);
        assert!(!app.shows("搜索成员或消息"));
        Ok(())
    }
    #[test]
    fn english_update_gate_keeps_retry_and_locking_contract() -> Result<(), String> {
        let mut app =
            Headless::start(EngineConfig::new(Root::of::<EnglishRetryFixture>())).unwrap();
        let retry = "role:button[Check again]";
        app.wait_for(CHECKING.get(true))?;
        app.wait_for("Attempts: 1")?;
        assert!(!app.screen().enabled(retry)?);
        assert!(app.press(retry).is_err());
        app.press("Finish this check")?;
        app.wait_for("Unable to connect to the update service.")?;
        app.wait_for("Check your network, DNS or proxy settings, then retry when connected. You can also try again later.")?;
        assert!(app.shows("You can’t enter the workspace until the update is complete."));
        assert!(app.screen().enabled(retry)?);
        assert!(!app.shows("更新完成前不可进入协作空间。"));
        assert!(!app.shows("Search members or messages"));
        app.press(retry)?;
        app.wait_for("Attempts: 2")?;
        app.press("Finish this check")?;
        app.wait_for("The update policy signature could not be verified.")?;
        assert!(app.screen().enabled(retry)?);
        assert!(!app.shows("Search members or messages"));
        Ok(())
    }
}
