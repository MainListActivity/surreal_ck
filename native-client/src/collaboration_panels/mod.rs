//! Conversation side panels, independent presentation with no service dependencies.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::{element::AnyElement, prelude::*};

mod details;
mod file_panel;
mod history_panel;
pub mod model;
mod parts;

use crate::collaboration_message::model::ScreenScope;
use model::{Intent, PanelData, PanelKind, ScopedIntent};
use parts::*;

pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<PanelData>,
    confirmed_index: Option<Rc<dyn Fn() -> AnyElement>>,
    resolve_asset: AssetResolver,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    scope: ScreenScope,
    conversation_id: String,
}

impl Presentation {
    pub fn new(
        data: Signal<PanelData>,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve_asset: AssetResolver,
    ) -> Self {
        let initial = data.get_untracked();
        Self {
            data,
            confirmed_index: None,
            dispatch,
            resolve_asset,
            scope: initial.scope,
            conversation_id: initial.conversation_id,
        }
    }

    pub fn with_confirmed_index(mut self, index: impl Fn() -> AnyElement + 'static) -> Self {
        self.confirmed_index = Some(Rc::new(index));
        self
    }

    fn intent_dispatch(&self) -> Rc<dyn Fn(Intent)> {
        let send = self.dispatch.clone();
        let scope = self.scope.clone();
        let conversation_id = self.conversation_id.clone();
        Rc::new(move |action| {
            send(ScopedIntent {
                scope: scope.clone(),
                conversation_id: conversation_id.clone(),
                action,
            })
        })
    }
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let scope = ui.scope.clone();
    let conversation_id = ui.conversation_id.clone();
    view()
        .flex_1()
        .border_l_1()
        .border_color(rgb(0xeaeaec))
        .bg(rgb(0xffffff))
        .child(
            when(
                move || data.get().valid_for(&scope, &conversation_id) && data.get().kind.is_some(),
                move || panel(ui.clone()),
            )
            .otherwise(|| {
                text(crate::lang::known_label("当前侧栏范围已失效，请重新打开。"))
                    .text_color(rgb(MUTED))
                    .p_3()
            }),
        )
}

fn panel(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let close = ui.intent_dispatch();
    let read = ui.intent_dispatch();
    let details_ui = ui.clone();
    let files_ui = ui.clone();
    let history_ui = ui.clone();
    let dismiss = ui.intent_dispatch();
    let confirmed_files = ui.confirmed_index.is_some();
    scroll()
        .test_id("collaboration-side-panel-scroll")
        .flex_1()
        .child(
            view()
                .p(px(22.))
                .gap(px(6.))
                .child(
                    view()
                        .h(px(34.))
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(
                            text(move || {
                                crate::lang::known(
                                    data.get().kind.map(PanelKind::label).unwrap_or_default(),
                                )
                            })
                            .text_size(px(17.))
                            .line_height(px(25.))
                            .font_weight(FontWeight::BOLD),
                        )
                        .child(
                            crate::low_window_probe!("关闭侧栏", button())
                                .accessibility_label(crate::lang::known_a11y("关闭侧栏"))
                                .on_press(move || close(Intent::Close))
                                .w(px(34.))
                                .h(px(34.))
                                .items_center()
                                .justify_center()
                                .rounded(px(9.))
                                .hover(|s| s.bg(rgb(SURFACE)))
                                .child(glyph(Icon::Close, 21., "#484c55")),
                        ),
                )
                .child(when(
                    move || {
                        let current = data.get();
                        !(confirmed_files && current.kind == Some(PanelKind::Files))
                            && current.status_text().is_some()
                    },
                    move || {
                        let read = read.clone();
                        view()
                            .gap_2()
                            .py_2()
                            .child(
                                text(move || {
                                    crate::lang::known(data.get().status_text().unwrap_or_default())
                                })
                                .text_size(px(13.))
                                .line_height(px(20.))
                                .text_color(rgb(MUTED)),
                            )
                            .child(when(
                                move || data.get().snapshot().retryable(),
                                move || {
                                    let read = read.clone();
                                    button()
                                        .on_press(move || {
                                            if let Some(kind) = data.get_untracked().kind {
                                                read(Intent::ReadAgain(kind));
                                            }
                                        })
                                        .px_3()
                                        .h(px(44.))
                                        .items_start()
                                        .justify_center()
                                        .rounded(px(8.))
                                        .bg(rgb(TINT))
                                        .child(
                                            text(crate::lang::known_label("重试"))
                                                .text_size(px(13.)),
                                        )
                                },
                            ))
                    },
                ))
                .child(when(
                    move || data.get().kind == Some(PanelKind::Details),
                    move || details::details(details_ui.clone()),
                ))
                .child(when(
                    move || data.get().kind == Some(PanelKind::Files),
                    move || {
                        let current = files_ui.clone();
                        let live = current.confirmed_index.clone();
                        let has_live = live.is_some();
                        when(
                            move || has_live,
                            move || live.as_ref().expect("confirmed file index")(),
                        )
                        .otherwise(move || file_panel::files(current.clone()))
                    },
                ))
                .child(when(
                    move || data.get().kind == Some(PanelKind::History),
                    move || history_panel::history(history_ui.clone()),
                ))
                .child(when(
                    move || data.get().notice.is_some(),
                    move || {
                        let dismiss = dismiss.clone();
                        view()
                            .p_2()
                            .gap_2()
                            .rounded(px(8.))
                            .bg(rgb(TINT))
                            .child(
                                text(move || {
                                    crate::lang::display_status(
                                        crate::lang::english(),
                                        &data.get().notice.unwrap_or_default(),
                                    )
                                })
                                .text_size(px(13.))
                                .line_height(px(20.)),
                            )
                            .child(
                                button()
                                    .on_press(move || dismiss(Intent::DismissNotice))
                                    .px_2()
                                    .h(px(44.))
                                    .items_start()
                                    .justify_center()
                                    .rounded(px(6.))
                                    .bg(rgb(GOLD))
                                    .child(
                                        text(crate::lang::known_label("关闭")).text_size(px(12.)),
                                    ),
                            )
                    },
                )),
        )
}
