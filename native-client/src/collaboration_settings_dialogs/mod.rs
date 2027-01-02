//! Settings navigation for the actual application. No synthetic preferences.
use nsh_base::button;
use nsh_core::prelude::*;

pub mod model;
mod parts;
use model::{Action, Flow, Page, Route};
use parts::*;

pub fn screen(flow: Flow, navigate: impl Fn(Route) + Copy + 'static) -> impl IntoElement {
    screen_with_top(flow, navigate, || view().h(px(0.)))
}

fn screen_with_top<E: IntoElement + 'static>(
    flow: Flow,
    navigate: impl Fn(Route) + Copy + 'static,
    top: impl Fn() -> E + Copy + 'static,
) -> impl IntoElement {
    when(
        move || flow.page().is_some(),
        move || {
            // Native modal cancellation is useful, but the actual message
            // hosts explicitly guard submission while this dialog is open:
            // the isolated focus regression shows a key can reach the draft.
            nsh_base::dialog().on_cancel(move || flow.close()).child(
                view().flex_1().child(top()).child(
                    view()
                        .flex_1()
                        .items_center()
                        .justify_center()
                        .bg(rgba(0x12162445).to_hsla())
                        .child(
                            button()
                                .absolute()
                                .left(px(0.))
                                .right(px(0.))
                                .top(px(0.))
                                .bottom(px(0.))
                                .accessibility_label(crate::lang::known_a11y("关闭设置弹层"))
                                .on_press(move || flow.close()),
                        )
                        .child(card(flow, navigate)),
                ),
            )
        },
    )
}

fn card(flow: Flow, navigate: impl Fn(Route) + Copy + 'static) -> impl IntoElement {
    let send = move |action| {
        if let Some(route) = flow.apply(action) {
            navigate(route);
        }
    };
    view()
        .w(|| px((window().width.0 * 0.94).min(440.)))
        // A minimum, not a clipped frame: longer labels or a preview-channel
        // warning may grow. Keep the approved frame where the real text fits.
        .min_h(move || {
            px(match flow.page() {
                Some(Page::Settings) => 248.,
                Some(Page::About) => 221.,
                Some(Page::Diagnostics) => 166.,
                None => 0.,
            })
        })
        .p(px(22.))
        // Keep the full three-line diagnostic notice and the actual 44px
        // toolbar target on the narrow screen. Reduce only surplus bottom
        // padding, not the notice's font, line height, or hit area. If text
        // needs more room the minimum-height card can still grow.
        .pb(move || {
            px(
                if flow.page() == Some(Page::Diagnostics) && window().width.0 <= 400. {
                    18.
                } else {
                    22.
                },
            )
        })
        .gap(px(14.))
        .rounded(px(18.))
        .bg(rgb(0xffffff))
        .text_color(rgb(INK))
        .shadow([BoxShadow {
            offset_x: px(0.),
            offset_y: px(8.),
            blur: px(48.),
            spread: px(0.),
            color: rgba(0x19192126).into(),
            inset: false,
        }])
        .child(
            view()
                .h(px(44.))
                .mt(px(-5.))
                .mb(px(-5.))
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    text(move || {
                        crate::lang::known(flow.page().map(Page::title).unwrap_or_default())
                    })
                    .text_size(px(17.))
                    .line_height(px(25.))
                    .font_weight(FontWeight::BOLD)
                    .translate_y(px(-1.)),
                )
                .child(view().flex_1())
                .child(
                    button()
                        .accessibility_label(move || {
                            flow.page().map(|page| {
                                SharedString::from(crate::lang::known(match page {
                                    Page::Settings => "管理账号与工作区",
                                    Page::About => "关于与更新",
                                    Page::Diagnostics => "打开开发者诊断",
                                }))
                            })
                        })
                        .on_press(move || {
                            let route = match flow.page() {
                                Some(Page::Settings) => Route::Account,
                                Some(Page::About) => Route::Updates,
                                Some(Page::Diagnostics) => Route::Diagnostics,
                                None => return,
                            };
                            send(Action::Navigate(route));
                        })
                        .min_w(px(44.))
                        .h(px(44.))
                        .px(px(8.))
                        .items_center()
                        .justify_center()
                        .rounded(px(9.))
                        .hover(|s| s.bg(rgb(SURFACE)))
                        .child(
                            text(move || {
                                crate::lang::known(match flow.page() {
                                    Some(Page::Settings) => "账号与工作区",
                                    Some(Page::About) => "关于与更新",
                                    Some(Page::Diagnostics) => "打开诊断页",
                                    None => "",
                                })
                            })
                            .text_size(px(13.))
                            .line_height(px(20.)),
                        ),
                )
                .child(
                    button()
                        .accessibility_label(crate::lang::known_a11y("关闭设置"))
                        .on_press(move || send(Action::Close))
                        .w(px(44.))
                        .h(px(44.))
                        .mr(px(-5.))
                        .items_center()
                        .justify_center()
                        .rounded(px(9.))
                        .hover(|s| s.bg(rgb(SURFACE)))
                        .child(close_icon()),
                ),
        )
        .child(when(
            move || flow.page() == Some(Page::Settings),
            move || {
                view()
                    .gap(px(14.))
                    .child(information("紧凑会话列表", "暂未开放"))
                    .child(information("按 Enter 发送消息", "当前方式，不可更改"))
                    .child(navigation("关于吉吉协作", true, move || {
                        send(Action::About)
                    }))
            },
        ))
        .child(when(
            move || flow.page() == Some(Page::About),
            move || {
                view()
                    .flex_1()
                    .gap(px(14.))
                    .child(
                        text(crate::lang::known_label("团队协作客户端"))
                            .text_size(px(14.))
                            .line_height(px(21.)),
                    )
                    .child(
                        text(move || {
                            format!(
                                "{}{}",
                                crate::lang::copy("当前版本：", "Current version: "),
                                env!("CARGO_PKG_VERSION")
                            )
                        })
                        .text_size(px(13.))
                        .line_height(px(20.))
                        .text_color(rgb(MUTED)),
                    )
                    .child(when(crate::first_screen::is_preview, || {
                        text(crate::lang::known_label(crate::first_screen::PREVIEW_LABEL))
                            .text_size(px(13.))
                            .line_height(px(20.))
                            .text_color(rgb(MUTED))
                    }))
                    .child(view().flex_1())
                    .child(navigation("开发者诊断", false, move || {
                        send(Action::DiagnosticInfo)
                    }))
            },
        ))
        .child(when(
            move || flow.page() == Some(Page::Diagnostics),
            move || {
                view()
                    .gap(px(2.))
                    .child(
                        text(crate::lang::known_label("仅供开发与排障"))
                            .text_size(px(14.))
                            .line_height(px(21.)),
                    )
                    .child(
                        text(|| {
                            let notice =
                                crate::lang::known(crate::first_screen::DIAGNOSTICS_NOTICE);
                            notice
                                .strip_prefix(crate::lang::copy(
                                    "仅供开发与排障：",
                                    "For development and troubleshooting: ",
                                ))
                                .unwrap_or(notice)
                        })
                        .text_size(px(13.))
                        .line_height(px(18.))
                        .text_color(rgb(MUTED)),
                    )
            },
        ))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
fn test_marker() -> impl IntoElement {
    view()
        .h(px(22.))
        .bg(rgb(0xffe7a2))
        .items_center()
        .justify_center()
        .child(text("示例 · 正式设置夹具 · 不连接真实服务").text_size(px(12.)))
}

#[cfg(any(test, all(debug_assertions, target_os = "linux", feature = "desktop")))]
#[component]
pub fn Fixture() -> impl IntoElement {
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    crate::lang::install_fixture();
    // The exact formal UI and controller, with an isolated route witness.
    // No account login, actual diagnostic activity, network or update starts.
    let flow = Flow::new();
    let destination = signal("测试未触发导航".to_owned());
    let draft = signal(String::new());
    let submissions = signal(0u32);
    on_key("escape", move |_| flow.close());
    view()
        .flex_1()
        .child(test_marker())
        .child(
            view()
                .flex_1()
                .bg(rgb(0xffffff))
                .gap_3()
                .p_4()
                .child(
                    crate::low_window_probe!("设置", button())
                        .accessibility_label(crate::lang::known_a11y("设置"))
                        .on_press(move || flow.open())
                        .h(px(44.))
                        .w(px(120.))
                        .bg(rgb(SURFACE))
                        .rounded(px(9.))
                        .items_center()
                        .justify_center()
                        .child(text(crate::lang::known_label("设置"))),
                )
                .child(
                    nsh_base::input()
                        .placeholder("夹具输入")
                        .value(move || draft.get())
                        .on_change(move |value: &str| draft.set(value.into()))
                        .on_submit(move |_: &str| {
                            if flow.allows_submit() {
                                submissions.update(|value| *value += 1);
                            }
                        }),
                )
                .child(text(move || format!("夹具草稿：{}", draft.get())))
                .child(text(move || format!("夹具提交次数：{}", submissions.get())))
                .child(text(move || destination.get())),
        )
        .child(screen_with_top(
            flow,
            move |route| {
                // Isolated fixture witness only; never an account, version
                // check, or diagnostic service call.
                eprintln!("settings-fixture:route={route:?}");
                destination.set(
                    match route {
                        Route::Account => "夹具记录：原账号与工作区入口（未登录）",
                        Route::Updates => "夹具记录：原关于与更新页面（未更新）",
                        Route::Diagnostics => "夹具记录：原诊断页面（未启动诊断）",
                    }
                    .into(),
                );
            },
            test_marker,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::Root;

    #[component]
    fn EnglishHostFixture() -> impl IntoElement {
        crate::lang::install();
        fixture()
    }
    #[test]
    fn english_host_formal_modal_preserves_existing_routes_and_unavailable_preferences()
    -> Result<(), String> {
        let mut app = nsh_testing::Headless::start(crate::lang::test_host_config(
            Root::of::<EnglishHostFixture>(),
            true,
        ))
        .map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(390.), px(844.)))?;
        app.press("Settings")?;
        app.wait_for("text:Compact chat list")?;
        app.wait_for("text:Not available yet")?;
        assert!(app.press("Compact chat list").is_err());
        assert!(app.press("Press Enter to send").is_err());
        app.press("About Jiji")?;
        app.wait_for(concat!("text:Current version: ", env!("CARGO_PKG_VERSION")))?;
        app.press("Developer diagnostics")?;
        app.wait_for("text:For development and troubleshooting")?;
        app.press("Open developer diagnostics")?;
        app.wait_for("text:夹具记录：原诊断页面（未启动诊断）")?;
        Ok(())
    }

    #[test]
    fn settings_routes_and_unavailable_preferences_are_truthful() -> Result<(), String> {
        let mut app =
            nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<Fixture>()))
                .map_err(|error| error.to_string())?;
        app.wait_for("设置")?;
        app.press("设置")?;
        app.wait_for("text:紧凑会话列表")?;
        app.wait_for("text:暂未开放")?;
        assert!(app.press("紧凑会话列表").is_err());
        assert!(app.press("按 Enter 发送消息").is_err());
        app.press("管理账号与工作区")?;
        app.wait_for("text:夹具记录：原账号与工作区入口（未登录）")?;
        assert!(!app.shows("关闭设置"));
        app.press("设置")?;
        app.wait_for("关于吉吉协作")?;
        app.press("关于吉吉协作")?;
        app.wait_for(concat!("text:当前版本：", env!("CARGO_PKG_VERSION")))?;
        app.press("关于与更新")?;
        app.wait_for("text:夹具记录：原关于与更新页面（未更新）")?;
        app.press("设置")?;
        app.wait_for("关于吉吉协作")?;
        app.press("关于吉吉协作")?;
        app.wait_for("开发者诊断")?;
        app.press("开发者诊断")?;
        app.wait_for("text:仅供开发与排障")?;
        app.press("打开开发者诊断")?;
        app.wait_for("text:夹具记录：原诊断页面（未启动诊断）")?;
        assert!(!app.shows("关闭设置"));
        Ok(())
    }

    #[test]
    fn closing_settings_retains_underlying_draft() -> Result<(), String> {
        let mut app =
            nsh_testing::Headless::start(crate::lang::test_chinese_config(Root::of::<Fixture>()))
                .map_err(|error| error.to_string())?;
        app.wait_for("text:夹具输入")?;
        app.type_text("text:夹具输入", "kept")?;
        app.press("设置")?;
        app.wait_for("text:紧凑会话列表")?;
        app.press_key("enter")?;
        app.press_key("escape")?;
        app.wait_for("text:夹具草稿：kept")?;
        app.wait_for("text:夹具提交次数：0")?;
        assert!(!app.shows("text:紧凑会话列表"));
        app.press("设置")?;
        app.wait_for("text:紧凑会话列表")?;
        app.press("关闭设置")?;
        app.wait_for("text:夹具草稿：kept")?;
        app.wait_for("text:夹具提交次数：0")?;
        assert!(!app.shows("text:紧凑会话列表"));
        Ok(())
    }
}
