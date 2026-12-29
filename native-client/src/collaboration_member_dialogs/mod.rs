//! Independent member and new-conversation dialog presentation.
use std::rc::Rc;

use nsh_base::{button, input};
use nsh_core::prelude::*;

use crate::{
    collaboration_contacts::model::{ReadPhase, Scope},
    collaboration_message::model::{Provenance, ScreenScope},
};
pub mod model;
mod parts;
use model::{DialogData, Intent, Page, ScopedIntent};
use parts::*;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<Option<DialogData>>,
    scope: ScreenScope,
    directory: Scope,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    resolve: AssetResolver,
}

impl Presentation {
    pub fn new(
        data: Signal<Option<DialogData>>,
        scope: ScreenScope,
        directory: Scope,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve: AssetResolver,
    ) -> Self {
        Self {
            data,
            scope,
            directory,
            dispatch,
            resolve,
        }
    }

    fn send(&self) -> Rc<dyn Fn(Intent)> {
        let scope = self.scope.clone();
        let directory_scope = self.directory.clone();
        let dispatch = self.dispatch.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                directory_scope: directory_scope.clone(),
                action,
            })
        })
    }
}

fn current(ui: &Presentation) -> Option<DialogData> {
    ui.data
        .get()
        .filter(|data| data.valid_for(&ui.scope, &ui.directory))
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let test = ui.clone();
    when(
        move || current(&test).is_some(),
        move || overlay(ui.clone()),
    )
}

fn overlay(ui: Presentation) -> impl IntoElement {
    let top = if ui.scope.provenance == Provenance::Example {
        22.
    } else {
        0.
    };
    let close = ui.send();
    view()
        .absolute()
        .left(px(0.))
        .right(px(0.))
        .top(px(top))
        .bottom(px(0.))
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
                .accessibility_label("关闭成员资料弹层")
                .on_press(move || close(Intent::Close)),
        )
        .child(modal(ui))
}

fn modal(ui: Presentation) -> impl IntoElement {
    let title = ui.clone();
    let profile_test = ui.clone();
    let profile_ui = ui.clone();
    let list_test = ui.clone();
    let list_ui = ui.clone();
    let status_test = ui.clone();
    let status_ui = ui.clone();
    let retry_test = ui.clone();
    let notice_test = ui.clone();
    let notice_ui = ui.clone();
    let close = ui.send();
    let retry = ui.send();
    let dismiss = ui.send();
    view()
        .w(|| px((window().width.0 * 0.94).min(440.)))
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
                .h(px(34.))
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    text(move || current(&title).map(|d| d.page.title()).unwrap_or_default())
                        .text_size(px(17.))
                        .line_height(px(25.))
                        .font_weight(FontWeight::BOLD),
                )
                .child(
                    button()
                        .accessibility_label("关闭")
                        .on_press(move || close(Intent::Close))
                        .w(px(34.))
                        .h(px(34.))
                        .items_center()
                        .justify_center()
                        .rounded(px(9.))
                        .hover(|s| s.bg(rgb(SURFACE)))
                        .child(close_icon()),
                ),
        )
        .child(when(
            move || current(&profile_test).is_some_and(|d| d.profile().is_some()),
            move || profile(profile_ui.clone()),
        ))
        .child(when(
            move || current(&list_test).is_some_and(|d| d.page == Page::NewConversation),
            move || new_conversation(list_ui.clone()),
        ))
        .child(when(
            move || current(&status_test).is_some_and(|d| d.status_text().is_some()),
            move || {
                let status_ui = status_ui.clone();
                let retry_test = retry_test.clone();
                let retry = retry.clone();
                view()
                    .gap_2()
                    .child(
                        text(move || {
                            current(&status_ui)
                                .and_then(|d| d.status_text())
                                .unwrap_or_default()
                        })
                        .text_size(px(14.)),
                    )
                    .child(when(
                        move || {
                            current(&retry_test).is_some_and(|d| {
                                matches!(d.phase, ReadPhase::Failed | ReadPhase::Offline)
                            })
                        },
                        move || {
                            let retry = retry.clone();
                            button()
                                .on_press(move || retry(Intent::ReadAgain))
                                .h(px(41.))
                                .rounded(px(10.))
                                .bg(rgb(GOLD))
                                .items_center()
                                .justify_center()
                                .child(text("重试").text_size(px(14.)))
                        },
                    ))
            },
        ))
        .child(when(
            move || current(&notice_test).is_some_and(|d| d.notice.is_some()),
            move || {
                let notice_ui = notice_ui.clone();
                let dismiss = dismiss.clone();
                view()
                    .p_2()
                    .gap_2()
                    .rounded(px(8.))
                    .bg(rgb(0xfff6d3))
                    .child(
                        text(move || {
                            current(&notice_ui)
                                .and_then(|d| d.notice)
                                .unwrap_or_default()
                        })
                        .text_size(px(13.)),
                    )
                    .child(
                        button()
                            .on_press(move || dismiss(Intent::DismissNotice))
                            .child(text("关闭提示").text_size(px(13.))),
                    )
            },
        ))
}

fn profile(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let picture = ui.clone();
    let name = ui.clone();
    let line = ui.clone();
    let self_test = ui.clone();
    let open = ui.clone();
    let call = ui.clone();
    let send = ui.send();
    let preview_call = ui.send();
    let personal = ui.send();
    view()
        .p(px(26.))
        .gap(px(16.))
        .items_center()
        .child(avatar(
            move || {
                data.get()
                    .and_then(|d| d.profile().cloned())
                    .map(|person| (person.name, person.picture))
                    .unwrap_or_default()
            },
            picture.resolve,
            86.,
        ))
        .child(
            text(move || {
                current(&name)
                    .and_then(|d| d.profile().map(|person| person.name.clone()))
                    .unwrap_or_default()
            })
            .text_size(px(20.))
            .line_height(px(28.))
            .font_weight(FontWeight::BOLD),
        )
        .child(
            text(move || {
                current(&line).map_or_else(String::new, |d| {
                    let mut parts = Vec::new();
                    if let Some(job) = d.profile().and_then(|person| person.job.clone()) {
                        parts.push(job);
                    }
                    if let Some(team) = d.team_name {
                        parts.push(team);
                    }
                    if parts.is_empty() {
                        "资料未提供".into()
                    } else {
                        parts.join(" · ")
                    }
                })
            })
            .text_size(px(13.))
            .line_height(px(19.5))
            .text_color(rgb(MUTED)),
        )
        .child(
            when(
                move || {
                    current(&self_test)
                        .is_some_and(|d| d.profile().is_some_and(|person| d.is_self(&person.id)))
                },
                move || {
                    let personal = personal.clone();
                    button()
                        .accessibility_label("个人设置")
                        .on_press(move || personal(Intent::PersonalSettings))
                        .w(px(88.))
                        .h(px(41.))
                        .rounded(px(10.))
                        .bg(rgb(SECONDARY))
                        .items_center()
                        .justify_center()
                        .child(text("个人设置").text_size(px(14.)))
                },
            )
            .otherwise(move || {
                let open = open.clone();
                let call = call.clone();
                let send = send.clone();
                let preview_call = preview_call.clone();
                view()
                    .mt(px(12.))
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .child(
                        button()
                            .accessibility_label("发消息")
                            .on_press(move || {
                                if let Some(person) =
                                    current(&open).and_then(|d| d.profile().cloned())
                                {
                                    send(Intent::OpenDirect(person.id));
                                }
                            })
                            .w(px(74.))
                            .h(px(41.))
                            .rounded(px(10.))
                            .bg(rgb(GOLD))
                            .items_center()
                            .justify_center()
                            .child(text("发消息").text_size(px(14.))),
                    )
                    .child(
                        button()
                            .accessibility_label("视频会议")
                            .on_press(move || {
                                if let Some(person) =
                                    current(&call).and_then(|d| d.profile().cloned())
                                {
                                    preview_call(Intent::PreviewCall(person.id));
                                }
                            })
                            .w(px(88.))
                            .h(px(41.))
                            .rounded(px(10.))
                            .bg(rgb(SECONDARY))
                            .items_center()
                            .justify_center()
                            .child(text("视频会议").text_size(px(14.))),
                    )
            }),
        )
}

fn new_conversation(ui: Presentation) -> impl IntoElement {
    let query = ui.clone();
    let query_edge = ui.clone();
    let candidates = ui.clone();
    let search = ui.send();
    let open = ui.send();
    let resolver = ui.resolve;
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
                    move || current(&query_edge).is_some_and(|d| !d.query.is_empty()),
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
                        .value(move || current(&query).map(|d| d.query).unwrap_or_default())
                        .on_change(move |value: &str| search(Intent::Search(value.to_owned())))
                        .placeholder("搜索团队成员")
                        .flex_1()
                        .text_size(px(14.)),
                ),
        )
        .child(each(
            move || {
                current(&candidates)
                    .map(|d| d.matches())
                    .unwrap_or_default()
            },
            |person| person.id.clone(),
            move |person, _| {
                let open = open.clone();
                button()
                    .on_press(move || open(Intent::OpenDirect(person.get_untracked().id)))
                    .w_full()
                    .h(px(56.))
                    .flex_row()
                    .items_center()
                    .gap_3()
                    .p(px(10.))
                    .rounded(px(9.))
                    .hover(|s| s.bg(rgb(SURFACE)))
                    .child(avatar(
                        move || {
                            let p = person.get();
                            (p.name, p.picture)
                        },
                        resolver,
                        36.,
                    ))
                    .child(
                        text(move || person.get().name)
                            .text_size(px(14.))
                            .line_height(px(21.))
                            .truncate(),
                    )
                    .child(view().flex_1())
                    .child(chat_icon())
            },
        ))
}
