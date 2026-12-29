//! Independent synthetic-capable meeting preview. No media or room access.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

use crate::collaboration_meeting::model::{Provenance, Scope};
pub mod model;
mod parts;
use model::{Intent, Page, PreviewData, ScopedIntent};
use parts::*;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<Option<PreviewData>>,
    scope: Scope,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    resolve: AssetResolver,
}

impl Presentation {
    pub fn new(
        data: Signal<Option<PreviewData>>,
        scope: Scope,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve: AssetResolver,
    ) -> Self {
        Self {
            data,
            scope,
            dispatch,
            resolve,
        }
    }

    fn send(&self) -> Rc<dyn Fn(Intent)> {
        let scope = self.scope.clone();
        let dispatch = self.dispatch.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                action,
            })
        })
    }
}

fn current(ui: &Presentation) -> Option<PreviewData> {
    ui.data.get().filter(|data| data.valid_for(&ui.scope))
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
                .accessibility_label("关闭会前预览")
                .on_press(move || close(Intent::Close)),
        )
        .child(modal(ui))
}

fn modal(ui: Presentation) -> impl IntoElement {
    let wide = ui.clone();
    let title = ui.clone();
    let name = ui.clone();
    let notice_test = ui.clone();
    let notice_ui = ui.clone();
    let close = ui.send();
    let dismiss = ui.send();
    let synthetic = ui.scope.provenance == Provenance::Example;
    view()
        .w(move || {
            px((window().width.0 * 0.94).min(
                if current(&wide).is_some_and(|d| d.page == Page::MeetingPreview) {
                    760.
                } else {
                    440.
                },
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
                        .rounded(px(9.))
                        .items_center()
                        .justify_center()
                        .hover(|s| s.bg(rgb(SURFACE)))
                        .child(glyph(Icon::Close, 21., "#484c55")),
                ),
        )
        .child(
            text(move || current(&name).map(|d| d.meeting_title).unwrap_or_default())
                .text_size(px(20.))
                .line_height(px(28.))
                .font_weight(FontWeight::BOLD),
        )
        .child(stage(ui.clone()))
        .child(
            text(if synthetic {
                "交互预览，不会采集音视频或拨出通话。"
            } else {
                "设备和会议连接状态尚未确认。"
            })
            .text_size(px(13.))
            .line_height(px(19.5))
            .text_color(rgb(MUTED)),
        )
        .child(controls(ui))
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

fn stage(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let synthetic = ui.scope.provenance == Provenance::Example;
    let background = ui.clone();
    let label = ui.clone();
    view()
        .w_full()
        .h(px(177.))
        .p(px(26.))
        .gap(px(16.))
        .items_center()
        .justify_center()
        .rounded(px(18.))
        .bg(move || {
            rgb(
                if synthetic && current(&background).is_some_and(|d| d.camera_choice == Some(true))
                {
                    0x374358
                } else {
                    0x222222
                },
            )
        })
        .child(avatar(
            move || {
                data.get()
                    .map(|d| (d.account.name, d.account.picture))
                    .unwrap_or_default()
            },
            ui.resolve,
        ))
        .child(
            text(move || {
                current(&label).map_or_else(String::new, |d| {
                    let state = if synthetic {
                        match d.camera_choice {
                            Some(true) => "视频模式",
                            Some(false) => "摄像头已关",
                            None => "状态未确认",
                        }
                    } else {
                        "设备状态未确认"
                    };
                    format!("{} · {}", d.account.name, state)
                })
            })
            .text_size(px(14.))
            .line_height(px(21.))
            .text_color(rgb(0xffffff)),
        )
}

fn controls(ui: Presentation) -> impl IntoElement {
    let mic_text = ui.clone();
    let mic_width = ui.clone();
    let mic_test = ui.clone();
    let mic_disabled = ui.clone();
    let mic_icon = ui.clone();
    let cam_text = ui.clone();
    let cam_test = ui.clone();
    let cam_icon = ui.clone();
    let cam_disabled = ui.clone();
    let page = ui.clone();
    let mic = ui.send();
    let camera = ui.send();
    let enter = ui.send();
    let leave = ui.send();
    view()
        .mt(px(12.))
        .flex_row()
        .flex_wrap()
        .gap_2()
        .child(
            button()
                .accessibility_label("示例麦克风偏好")
                .on_press(move || {
                    if let Some(value) = current(&mic_test).and_then(|d| d.microphone_choice) {
                        mic(Intent::ChooseMicrophone(!value));
                    }
                })
                .disabled(move || {
                    current(&mic_disabled)
                        .and_then(|d| d.microphone_choice)
                        .is_none()
                })
                .w(move || {
                    px(
                        if current(&mic_width).is_some_and(|d| d.microphone_choice == Some(true)) {
                            84.
                        } else {
                            112.
                        },
                    )
                })
                .h(px(41.))
                .flex_row()
                .gap_2()
                .rounded(px(10.))
                .bg(rgb(SECONDARY))
                .items_center()
                .justify_center()
                .child(
                    when(
                        move || {
                            current(&mic_icon).is_some_and(|d| d.microphone_choice == Some(true))
                        },
                        || glyph(Icon::Microphone, 17., "#202127"),
                    )
                    .otherwise(|| glyph(Icon::MicrophoneOff, 17., "#202127")),
                )
                .child(
                    text(
                        move || match current(&mic_text).and_then(|d| d.microphone_choice) {
                            Some(true) => "静音",
                            Some(false) => "解除静音",
                            None => "未确认",
                        },
                    )
                    .text_size(px(14.)),
                ),
        )
        .child(
            button()
                .accessibility_label("示例摄像头偏好")
                .on_press(move || {
                    if let Some(value) = current(&cam_test).and_then(|d| d.camera_choice) {
                        camera(Intent::ChooseCamera(!value));
                    }
                })
                .disabled(move || {
                    current(&cam_disabled)
                        .and_then(|d| d.camera_choice)
                        .is_none()
                })
                .w(px(112.))
                .h(px(41.))
                .flex_row()
                .gap_2()
                .rounded(px(10.))
                .bg(rgb(SECONDARY))
                .items_center()
                .justify_center()
                .child(
                    when(
                        move || current(&cam_icon).is_some_and(|d| d.camera_choice == Some(true)),
                        || glyph(Icon::Camera, 17., "#202127"),
                    )
                    .otherwise(|| glyph(Icon::CameraOff, 17., "#202127")),
                )
                .child(
                    text(
                        move || match current(&cam_text).and_then(|d| d.camera_choice) {
                            Some(true) => "关闭视频",
                            Some(false) => "开启视频",
                            None => "未确认",
                        },
                    )
                    .text_size(px(14.)),
                ),
        )
        .child(
            when(
                move || current(&page).is_some_and(|d| d.page == Page::Prejoin),
                move || {
                    let enter = enter.clone();
                    button()
                        .accessibility_label("进入预览")
                        .on_press(move || enter(Intent::EnterPreview))
                        .w(px(88.))
                        .h(px(41.))
                        .rounded(px(10.))
                        .bg(rgb(GOLD))
                        .hover(|s| s.bg(rgb(0xf9ce25)))
                        .items_center()
                        .justify_center()
                        .child(text("进入预览").text_size(px(14.)))
                },
            )
            .otherwise(move || {
                let leave = leave.clone();
                button()
                    .accessibility_label("离开预览")
                    .on_press(move || leave(Intent::LeavePreview))
                    .w(px(84.))
                    .h(px(41.))
                    .rounded(px(10.))
                    .bg(rgb(LEAVE))
                    .hover(|s| s.bg(rgb(0xf9ce25)))
                    .flex_row()
                    .gap_2()
                    .items_center()
                    .justify_center()
                    .child(glyph(Icon::Leave, 17., "#ffffff"))
                    .child(text("离开").text_size(px(14.)).text_color(rgb(0xffffff)))
            }),
        )
}
