//! Scoped assistant-dialog UI. No chat reader, AI requests, quota or sender.
use crate::collaboration_message::model::{Provenance, ScreenScope};
use nsh_base::button;
use nsh_core::prelude::*;
use std::rc::Rc;
pub mod model;
mod parts;
use model::{DialogData, Intent, Prompt, ScopedIntent};
use parts::*;

#[derive(Clone)]
pub struct Presentation {
    data: Signal<Option<DialogData>>,
    scope: ScreenScope,
    conversation_id: String,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
}

impl Presentation {
    pub fn new(
        data: Signal<Option<DialogData>>,
        scope: ScreenScope,
        conversation_id: String,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
    ) -> Self {
        Self {
            data,
            scope,
            conversation_id,
            dispatch,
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
        .filter(|d| d.valid_for(&ui.scope, &ui.conversation_id))
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let available = ui.clone();
    when(
        move || current(&available).is_some(),
        move || overlay(ui.clone()),
    )
}

fn overlay(ui: Presentation) -> impl IntoElement {
    let close = ui.send();
    let offset = if ui.scope.provenance == Provenance::Example {
        22.
    } else {
        0.
    };
    view()
        .absolute()
        .left(px(0.))
        .right(px(0.))
        .top(px(offset))
        .bottom(px(0.))
        .justify_center()
        .items_center()
        .bg(rgba(0x12162445).to_hsla())
        .child(
            button()
                .absolute()
                .left(px(0.))
                .right(px(0.))
                .top(px(0.))
                .bottom(px(0.))
                .accessibility_label("关闭问问吉吉")
                .on_press(move || close(Intent::Close)),
        )
        .child(modal(ui))
}

fn modal(ui: Presentation) -> impl IntoElement {
    let close = ui.send();
    let answer_test = ui.clone();
    let answer_ui = ui.clone();
    let provenance = ui.scope.provenance;
    let mut card = view()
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
                    text("问问吉吉")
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
                        .child(close_icon()),
                ),
        )
        .child(
            view()
                .p(px(26.))
                .gap(px(16.))
                .items_center()
                .child(brand())
                .child(
                    text("想了解这段会话的什么？")
                        .text_size(px(20.))
                        .line_height(px(28.))
                        .font_weight(FontWeight::BOLD),
                )
                .child(
                    text(if provenance == Provenance::Example {
                        "本地演示 · 仅整理当前会话，不会上传消息"
                    } else {
                        "由宿主确认当前会话与功能是否可用。"
                    })
                    .text_size(px(13.))
                    .line_height(px(19.5))
                    .text_color(rgb(MUTED)),
                ),
        );
    for prompt in [Prompt::Recap, Prompt::Tasks, Prompt::Reply] {
        let send = ui.send();
        let enabled = ui.clone();
        card = card.child(
            button()
                .accessibility_label(prompt.label())
                .on_press(move || send(Intent::Choose(prompt)))
                .disabled(move || !current(&enabled).is_some_and(|d| d.can_request))
                .w_full()
                .h(px(41.))
                .px(px(10.))
                .flex_row()
                .items_center()
                .justify_between()
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(text(prompt.label()).text_size(px(14.)).line_height(px(21.)))
                .child(arrow()),
        );
    }
    card.child(when(
        move || current(&answer_test).is_some_and(|d| d.current_answer().is_some()),
        move || {
            let copy = answer_ui.clone();
            let enabled = answer_ui.clone();
            let send = answer_ui.send();
            view()
                .gap(px(14.))
                .child(
                    view().w_full().p(px(15.)).bg(rgb(0xfff8dc)).child(
                        text(move || {
                            current(&copy)
                                .and_then(|d| d.current_answer().map(str::to_owned))
                                .unwrap_or_default()
                        })
                        .w_full()
                        .text_size(px(14.))
                        .line_height(px(21.)),
                    ),
                )
                .child(
                    button()
                        .accessibility_label("插入输入框")
                        .on_press(move || send(Intent::InsertIntoDraft))
                        .disabled(move || !current(&enabled).is_some_and(|d| d.can_insert))
                        .w_full()
                        .h(px(41.))
                        .rounded(px(10.))
                        .items_center()
                        .justify_center()
                        .bg(rgb(GOLD))
                        .hover(|s| s.bg(rgb(0xf9ce25)))
                        .child(text("插入输入框").text_size(px(14.))),
                )
        },
    ))
}
