//! Independent overlay presentation; no service, filesystem, media or identity changes.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

use crate::collaboration_message::model::{AttachmentKind, Provenance, ReadPhase, ScreenScope};
pub mod model;
mod parts;
use model::{Body, DialogData, Intent, ScopedIntent};
use parts::*;

pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<Option<DialogData>>,
    scope: ScreenScope,
    conversation_id: String,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    resolve: AssetResolver,
}

impl Presentation {
    pub fn new(
        data: Signal<Option<DialogData>>,
        scope: ScreenScope,
        conversation_id: String,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve: AssetResolver,
    ) -> Self {
        Self {
            data,
            scope,
            conversation_id,
            dispatch,
            resolve,
        }
    }

    fn send(&self) -> Rc<dyn Fn(Intent)> {
        let scope = self.scope.clone();
        let conversation_id = self.conversation_id.clone();
        let dispatch = self.dispatch.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                conversation_id: conversation_id.clone(),
                action,
            })
        })
    }
}

fn current(ui: &Presentation) -> Option<DialogData> {
    ui.data
        .get()
        .filter(|data| data.valid_for(&ui.scope, &ui.conversation_id))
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
                .accessibility_label("关闭预览")
                .on_press(move || close(Intent::Close)),
        )
        .child(modal(ui))
}

fn modal(ui: Presentation) -> impl IntoElement {
    let is_file = ui.clone();
    let title_ui = ui.clone();
    let ready = ui.clone();
    let stale = ui.clone();
    let status = ui.clone();
    let status_content = ui.clone();
    let notice_test = ui.clone();
    let notice_ui = ui.clone();
    let close = ui.send();
    let read = ui.send();
    let dismiss = ui.send();
    view()
        .w(move || {
            width(
                current(&is_file).is_some_and(|d| matches!(d.body, Some(Body::Attachment { .. }))),
            )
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
        .child(heading(
            move || {
                if current(&title_ui)
                    .is_some_and(|d| matches!(d.body, Some(Body::Attachment { .. })))
                {
                    "文件预览".into()
                } else {
                    "群公告".into()
                }
            },
            move || close(Intent::Close),
        ))
        .child(when(
            move || {
                current(&ready).is_some_and(|d| d.phase == ReadPhase::Ready && d.body.is_some())
            },
            move || body(ui.clone()),
        ))
        .child(when(
            move || current(&stale).is_some_and(|d| d.status_text().is_some()),
            move || {
                let status = status.clone();
                let read = read.clone();
                view()
                    .gap_2()
                    .child(
                        text(move || {
                            current(&status)
                                .and_then(|d| d.status_text())
                                .unwrap_or_default()
                        })
                        .text_size(px(14.)),
                    )
                    .child(when(
                        {
                            let status = status_content.clone();
                            move || {
                                current(&status).is_some_and(|d| {
                                    matches!(d.phase, ReadPhase::Failed | ReadPhase::Offline)
                                })
                            }
                        },
                        move || {
                            let read = read.clone();
                            button()
                                .on_press(move || read(Intent::ReadAgain))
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
                let status = notice_ui.clone();
                let dismiss = dismiss.clone();
                view()
                    .p_2()
                    .gap_2()
                    .rounded(px(8.))
                    .bg(rgb(0xfff6d3))
                    .child(
                        text(move || current(&status).and_then(|d| d.notice).unwrap_or_default())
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

fn body(ui: Presentation) -> impl IntoElement {
    let test = ui.clone();
    let announcement = ui.clone();
    view().gap(px(14.)).child(
        when(
            move || {
                current(&test).is_some_and(|d| matches!(d.body, Some(Body::Announcement { .. })))
            },
            move || announcement_body(announcement.clone()),
        )
        .otherwise(move || attachment_body(ui.clone())),
    )
}

fn announcement_body(ui: Presentation) -> impl IntoElement {
    let copy = ui.clone();
    let test = ui.clone();
    let start = ui.send();
    view()
        .gap(px(14.))
        .child(
            text(move || match current(&copy).and_then(|d| d.body) {
                Some(Body::Announcement { text, .. }) => text,
                _ => String::new(),
            })
            .text_size(px(14.))
            .line_height(px(21.)),
        )
        .child(
            button()
                .accessibility_label("发起设计评审会议")
                .on_press(move || start(Intent::StartReview))
                .disabled(move || {
                    !current(&test).is_some_and(|d| {
                        d.phase == ReadPhase::Ready
                            && matches!(
                                d.body,
                                Some(Body::Announcement {
                                    can_start_review: true,
                                    ..
                                })
                            )
                    })
                })
                .h(px(41.))
                .w_full()
                .rounded(px(10.))
                .bg(rgb(GOLD))
                .items_center()
                .justify_center()
                .child(text("发起设计评审会议").text_size(px(14.))),
        )
}

fn attachment_body(ui: Presentation) -> impl IntoElement {
    let is_image = ui.clone();
    let picture = ui.clone();
    let resolver = ui.resolve;
    let file_name = ui.clone();
    let download_state = ui.clone();
    let download_enabled = ui.clone();
    let send = ui.send();
    view()
        .gap(px(14.))
        .child(
            when(
                move || {
                    current(&is_image).is_some_and(|d| match d.body {
                        Some(Body::Attachment {
                            kind: AttachmentKind::Image,
                            picture: Some(ref key),
                            ..
                        }) => resolver(key).is_some(),
                        _ => false,
                    })
                },
                move || {
                    let picture = picture.clone();
                    image(move || match current(&picture).and_then(|d| d.body) {
                        Some(Body::Attachment {
                            picture: Some(key), ..
                        }) => resolver(&key).unwrap_or_default(),
                        _ => String::new(),
                    })
                    .w(|| px((width(true).0 - 44.).max(0.)))
                    .h(|| {
                        px(((width(true).0 - 44.).max(0.) * 529. / 940.)
                            .min(window().height.0 * 0.63))
                    })
                },
            )
            .otherwise(|| {
                view()
                    .w_full()
                    .h(px(400.))
                    .child(text("可下载后查看").text_size(px(14.)).line_height(px(21.)))
            }),
        )
        .child(
            view()
                .mt(px(12.))
                .flex_row()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    text(move || match current(&file_name).and_then(|d| d.body) {
                        Some(Body::Attachment { name, .. }) => name,
                        _ => String::new(),
                    })
                    .text_size(px(14.))
                    .font_weight(FontWeight::MEDIUM)
                    .truncate()
                    .flex_1(),
                )
                .child(
                    button()
                        .accessibility_label("下载")
                        .on_press(move || {
                            if let Some(Body::Attachment {
                                reference,
                                can_download: true,
                                ..
                            }) = current(&download_state).and_then(|d| {
                                if d.phase == ReadPhase::Ready {
                                    d.body
                                } else {
                                    None
                                }
                            }) {
                                send(Intent::Download(reference));
                            }
                        })
                        .disabled(move || {
                            !current(&download_enabled).is_some_and(|d| {
                                d.phase == ReadPhase::Ready
                                    && matches!(
                                        d.body,
                                        Some(Body::Attachment {
                                            can_download: true,
                                            ..
                                        })
                                    )
                            })
                        })
                        .w(px(83.))
                        .h(px(41.))
                        .flex_shrink_0()
                        .flex_row()
                        .items_center()
                        .justify_center()
                        .gap_2()
                        .rounded(px(10.))
                        .bg(rgb(GOLD))
                        .child(download_icon())
                        .child(text("下载").text_size(px(14.))),
                ),
        )
}
