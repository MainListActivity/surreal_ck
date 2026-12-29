//! Pure presentation for account/workspace-scoped settings dialogs.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

use crate::collaboration_message::model::{Provenance, ScreenData, ScreenScope};
pub mod model;
mod parts;
use model::{Intent, Page, ScopedIntent};
use parts::*;

#[derive(Clone)]
pub struct Presentation {
    pub messages: Signal<ScreenData>,
    pub page: Signal<Option<Page>>,
    scope: ScreenScope,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
}

impl Presentation {
    pub fn new(
        messages: Signal<ScreenData>,
        page: Signal<Option<Page>>,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
    ) -> Self {
        Self {
            scope: messages.get_untracked().scope,
            messages,
            page,
            dispatch,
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

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.messages;
    let page = ui.page;
    let scope = ui.scope.clone();
    when(
        move || page.get().is_some() && data.get().scope == scope,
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
                .accessibility_label("关闭设置弹层")
                .on_press(move || close(Intent::Close)),
        )
        .child(modal(ui))
}

fn modal(ui: Presentation) -> impl IntoElement {
    let page = ui.page;
    let close = ui.send();
    let settings_ui = ui.clone();
    let about_ui = ui.clone();
    let diagnostics_ui = ui.clone();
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
                    text(move || page.get().map(Page::title).unwrap_or_default())
                        .text_size(px(17.))
                        .line_height(px(25.))
                        .font_weight(FontWeight::BOLD)
                        .style_when(
                            move || page.get() == Some(Page::Settings),
                            |style| style.translate_y(px(-2.)),
                        ),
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
            move || page.get() == Some(Page::Settings),
            move || settings(settings_ui.clone()),
        ))
        .child(when(
            move || page.get() == Some(Page::About),
            move || about(about_ui.clone()),
        ))
        .child(when(
            move || page.get() == Some(Page::Diagnostics),
            move || diagnostics(diagnostics_ui.clone()),
        ))
}

fn settings(ui: Presentation) -> impl IntoElement {
    let data = ui.messages;
    let compact = ui.send();
    let enter = ui.send();
    let about = ui.send();
    view()
        .gap(px(14.))
        .child(preference(
            "紧凑会话列表",
            move || data.get().compact_sessions,
            Intent::SetCompact,
            move |intent| compact(intent),
        ))
        .child(preference(
            "按 Enter 发送消息",
            move || data.get().send_on_enter,
            Intent::SetEnterSends,
            move |intent| enter(intent),
        ))
        .child(
            button()
                .accessibility_label("关于吉吉协作")
                .on_press(move || about(Intent::About))
                .w_full()
                .h(px(44.))
                .flex_row()
                .items_center()
                .gap_3()
                .p(px(10.))
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(brand())
                .child(text("关于吉吉协作").text_size(px(14.)).line_height(px(21.)))
                .child(view().flex_1())
                .child(chevron()),
        )
}

fn about(ui: Presentation) -> impl IntoElement {
    let synthetic = ui.scope.provenance == Provenance::Example;
    let diagnostics = ui.send();
    view()
        .gap(px(14.))
        .child(
            text(if synthetic {
                "团队协作客户端 · 界面预览"
            } else {
                "团队协作客户端"
            })
            .text_size(px(14.))
            .line_height(px(21.)),
        )
        .child(
            text(if synthetic {
                "示例会话仅在当前页面中交互，不会实际发送消息、传输文件或接入会议。"
            } else {
                "关于信息由正式宿主提供。"
            })
            .text_size(px(13.))
            .line_height(px(19.5))
            .text_color(rgb(MUTED)),
        )
        .child(
            button()
                .accessibility_label("开发者诊断")
                .on_press(move || diagnostics(Intent::Diagnostics))
                .w_full()
                .h(px(41.))
                .flex_row()
                .items_center()
                .justify_between()
                .p(px(10.))
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(text("开发者诊断").text_size(px(14.)).line_height(px(21.)))
                .child(chevron()),
        )
}

fn diagnostics(ui: Presentation) -> impl IntoElement {
    let synthetic = ui.scope.provenance == Provenance::Example;
    view()
        .gap(px(14.))
        .child(
            text(if synthetic {
                "本地交互预览 · 未连接原生传输服务"
            } else {
                "诊断信息暂未开通"
            })
            .text_size(px(14.))
            .line_height(px(21.)),
        )
        .child(
            text(if synthetic {
                "媒体采集：未启用\n文件传输：仅本地预览"
            } else {
                "尚未取得可展示的状态。"
            })
            .text_size(px(13.))
            .line_height(px(19.5))
            .text_color(rgb(MUTED))
            .translate_y(px(-2.)),
        )
}
