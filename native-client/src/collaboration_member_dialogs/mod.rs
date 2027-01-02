//! D06/D07 native presentation. All actions are scoped host intents.
use std::rc::Rc;

use nsh_base::button;
#[cfg(feature = "experimental-enterprise-signaling")]
use nsh_base::input;
use nsh_core::prelude::*;

pub(crate) mod model;
mod parts;
#[cfg(feature = "experimental-enterprise-signaling")]
use model::NewConversation;
use model::{Action, Profile, Scope};
use parts::*;

type Dispatch = Rc<dyn Fn(Scope, Action)>;

fn send(scope: Scope, dispatch: Dispatch) -> Rc<dyn Fn(Action)> {
    Rc::new(move |action| dispatch(scope.clone(), action))
}

fn frame(
    title: &'static str,
    close_label: &'static str,
    marker: bool,
    action: Rc<dyn Fn(Action)>,
    minimum: f32,
    header_action: impl IntoElement + 'static,
    content: impl IntoElement + 'static,
) -> impl IntoElement {
    let cancel = action.clone();
    let close = action.clone();
    nsh_base::dialog()
        .on_cancel(move || cancel(Action::Close))
        .child(
            view()
                .flex_1()
                .child(when(move || marker, || view().h(px(22.))))
                .child(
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
                                .accessibility_label(crate::lang::known_a11y("关闭成员弹层"))
                                .on_press(move || close(Action::Close)),
                        )
                        .child(
                            view()
                                .w(|| px((window().width.0 * 0.94).min(440.)))
                                .min_h(move || {
                                    px(minimum.min(
                                        (window().height.0 - keyboard_height().0 - 32.).max(140.),
                                    ))
                                })
                                .p(px(22.))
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
                                            text(crate::lang::known_label(title))
                                                .text_size(px(17.))
                                                .line_height(px(25.))
                                                .font_weight(FontWeight::BOLD),
                                        )
                                        .child(view().flex_1())
                                        .child(header_action)
                                        .child(
                                            button()
                                                .accessibility_label(crate::lang::known_a11y(
                                                    close_label,
                                                ))
                                                .on_press(move || action(Action::Close))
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
                                .child(
                                    scroll()
                                        .keyboard_taps(KeyboardTaps::Handled)
                                        .test_id("member-dialog-scroll")
                                        .max_h(|| {
                                            px((window().height.0 - keyboard_height().0 - 130.)
                                                .max(100.))
                                        })
                                        .child(content),
                                ),
                        ),
                ),
        )
}

fn action_button(
    label: &'static str,
    accessibility: &'static str,
    gold: bool,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    action_button_with_width(label, accessibility, gold, 74., disabled, press)
}

fn action_button_with_width(
    label: &'static str,
    accessibility: &'static str,
    gold: bool,
    minimum: f32,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(crate::lang::known_a11y(accessibility))
        .disabled(disabled)
        .on_press(press)
        .h(px(44.))
        .min_w(px(minimum))
        .px_3()
        .rounded(px(10.))
        .bg(rgb(if gold { GOLD } else { SECONDARY }))
        .disabled_style(|s| s.bg(rgb(SECONDARY)).opacity(0.65))
        .items_center()
        .justify_center()
        .child(text(crate::lang::known_label(label)).text_size(px(14.)))
}

pub(crate) fn profile(
    data: impl Fn() -> Profile + Copy + 'static,
    marker: bool,
    dispatch: Dispatch,
) -> impl IntoElement {
    let initial = data();
    let action = send(initial.scope, dispatch);
    let personal = action.clone();
    let invite = action.clone();
    let meeting = action.clone();
    frame(
        "成员资料",
        "关闭资料卡",
        marker,
        action,
        if initial.is_self { 367. } else { 379. },
        view().w(px(0.)).h(px(0.)),
        view()
            .p(px(18.))
            .gap(px(10.))
            .items_center()
            .child(avatar(move || (data().person.name, None), |_| None, 86.))
            .child(
                text(move || data().person.name)
                    .text_size(px(20.))
                    .line_height(px(28.))
                    .font_weight(FontWeight::BOLD),
            )
            .child(
                text(move || {
                    let person = data().person;
                    if person.email.is_empty() {
                        crate::lang::known("邮箱未提供").to_owned()
                    } else {
                        person.email
                    }
                })
                .text_size(px(13.))
                .line_height(px(19.5))
                .text_color(rgb(MUTED)),
            )
            .child(
                text(move || {
                    let profile = data();
                    let mut info = vec![if profile.person.pending {
                        crate::lang::known("待加入").to_owned()
                    } else if profile.person.admin {
                        crate::lang::known("管理员").to_owned()
                    } else {
                        crate::lang::known("成员").to_owned()
                    }];
                    if let Some(workspace) = profile.workspace {
                        info.push(workspace);
                    }
                    info.join(" · ")
                })
                .text_size(px(13.))
                .line_height(px(19.5))
                .text_color(rgb(MUTED)),
            )
            .child(when(
                move || data().hint.is_some(),
                move || {
                    text(move || {
                        crate::lang::display_status(
                            crate::lang::english(),
                            &data().hint.unwrap_or_default(),
                        )
                    })
                    .text_size(px(13.))
                    .line_height(px(19.5))
                    .text_color(rgb(MUTED))
                },
            ))
            .child(
                when(
                    move || data().is_self,
                    move || {
                        let personal = personal.clone();
                        action_button_with_width(
                            "个人设置",
                            "个人设置",
                            false,
                            88.,
                            || false,
                            move || personal(Action::Account),
                        )
                    },
                )
                .otherwise(move || {
                    let invite = invite.clone();
                    let meeting = meeting.clone();
                    view()
                        .mt(px(12.))
                        .flex_row()
                        .flex_wrap()
                        .items_center()
                        .justify_center()
                        .gap_2()
                        .child(action_button(
                            "发消息",
                            "发消息",
                            true,
                            move || !(data().can_message && data().person.eligible),
                            move || invite(Action::Invite(data().person.id)),
                        ))
                        .child(action_button_with_width(
                            "视频会议",
                            "发起会议",
                            false,
                            88.,
                            move || !data().can_meeting,
                            move || meeting(Action::Meeting(data().person.id)),
                        ))
                }),
            ),
    )
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(crate) fn new_conversation(
    data: impl Fn() -> NewConversation + Copy + 'static,
    marker: bool,
    dispatch: Dispatch,
) -> impl IntoElement {
    let action = send(data().scope, dispatch);
    // Escape is treated as a text-editing key by NSH's automatic keymap.
    // While this scoped dialog owner lives, close it even from the focused
    // search input. The owner removes this one binding when the dialog closes.
    let cancel = action.clone();
    on_key_with(
        "escape",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| cancel(Action::Close),
    );
    let search = action.clone();
    let open = action.clone();
    let connect = action.clone();
    let relay = action.clone();
    let setup = action.clone();
    let retry = action.clone();
    frame(
        "新建会话",
        "关闭新建会话",
        marker,
        action,
        131.,
        when(
            move || data().settings,
            move || {
                let setup = setup.clone();
                button()
                    .accessibility_label(crate::lang::known_a11y("连接设置"))
                    .on_press(move || setup(Action::ConnectionSettings))
                    .min_w(px(44.))
                    .h(px(44.))
                    .px(px(8.))
                    .rounded(px(9.))
                    .bg(rgb(SECONDARY))
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgb(SURFACE)))
                    .child(
                        text(crate::lang::known_label("连接设置 / 收到的邀请"))
                            .text_size(px(13.))
                            .line_height(px(20.)),
                    )
            },
        ),
        view()
            .gap(px(14.))
            .child(
                view()
                    .h(px(39.))
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .rounded(px(11.))
                    .bg(rgb(SURFACE))
                    .style_when(
                        move || !data().query.is_empty(),
                        |style| {
                            style.shadow([BoxShadow {
                                offset_x: px(0.),
                                offset_y: px(0.),
                                blur: px(0.),
                                spread: px(1.),
                                color: rgba(0xe3bd3bff).into(),
                                inset: false,
                            }])
                        },
                    )
                    .child(search_icon())
                    .child(
                        input()
                            .test_id("member-dialog-search")
                            .value(move || data().query)
                            .on_change(move |value: &str| search(Action::Search(value.to_owned())))
                            .placeholder(crate::lang::known_label("搜索团队成员"))
                            .flex_1()
                            .text_size(px(14.)),
                    ),
            )
            .child(when(
                move || data().failure.is_some() || data().status.is_some(),
                move || {
                    text(move || {
                        crate::lang::display_status(
                            crate::lang::english(),
                            &data().failure.or(data().status).unwrap_or_default(),
                        )
                    })
                    .text_size(px(13.))
                    .line_height(px(19.5))
                    .text_color(rgb(MUTED))
                },
            ))
            .child(each(
                move || data().matches(),
                |person| person.id.clone(),
                move |person, _| {
                    let open = open.clone();
                    button()
                        .accessibility_label(move || {
                            let person = person.get();
                            Some(SharedString::from(format!(
                                "{} · {}",
                                person.name, person.email
                            )))
                        })
                        .disabled(move || !person.get().eligible)
                        .disabled_style(|s| s.opacity(0.7))
                        .on_press(move || open(Action::Invite(person.get_untracked().id)))
                        .w_full()
                        .h(px(56.))
                        .flex_row()
                        .items_center()
                        .gap_3()
                        .p(px(10.))
                        .rounded(px(9.))
                        .hover(|s| s.bg(rgb(SURFACE)))
                        .child(avatar(move || (person.get().name, None), |_| None, 36.))
                        .child(
                            view()
                                .flex_1()
                                .min_w(px(0.))
                                .child(
                                    text(move || person.get().name)
                                        .text_size(px(14.))
                                        .truncate(),
                                )
                                .child(when(
                                    move || person.get().pending,
                                    || {
                                        text(crate::lang::known_label("待加入 · 不可邀请"))
                                            .text_size(px(12.))
                                            .text_color(rgb(MUTED))
                                    },
                                )),
                        )
                        .child(when(move || person.get().eligible, chat_icon))
                },
            ))
            .child(when(
                move || data().empty_text().is_some(),
                move || {
                    text(move || crate::lang::known(data().empty_text().unwrap_or_default()))
                        .text_size(px(14.))
                        .text_color(rgb(MUTED))
                },
            ))
            .child(when(
                move || data().can_connect,
                move || {
                    let connect = connect.clone();
                    let relay = relay.clone();
                    view()
                        .flex_row()
                        .flex_wrap()
                        .gap_2()
                        .child(action_button(
                            "连接团队会话",
                            "连接团队会话",
                            true,
                            || false,
                            move || connect(Action::Connect),
                        ))
                        .child(action_button(
                            "使用会议中继",
                            "使用会议中继",
                            false,
                            || false,
                            move || relay(Action::Relay),
                        ))
                },
            ))
            .child(when(
                move || data().can_retry_directory,
                move || {
                    let retry = retry.clone();
                    action_button(
                        "选择工作区后重试",
                        "选择工作区后重试",
                        false,
                        || false,
                        move || retry(Action::RetryDirectory),
                    )
                },
            )),
    )
}
