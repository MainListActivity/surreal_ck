//! Native contacts presentation only. No authentication, network or storage.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::{element::ImageSrc, prelude::*};

mod directory;
pub mod model;
mod parts;

use model::{Destination, Intent, Provenance, Scope, ScopedIntent, ScreenData};
use parts::*;

pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<ScreenData>,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    pub resolve_asset: AssetResolver,
    empty_icon: Option<fn() -> ImageSrc>,
    scope: Scope,
}

impl Presentation {
    pub fn new(
        data: Signal<ScreenData>,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve_asset: AssetResolver,
    ) -> Self {
        let scope = data.get_untracked().scope;
        Self {
            data,
            dispatch,
            resolve_asset,
            empty_icon: None,
            scope,
        }
    }

    /// Retain a host's existing empty-state illustration without adding
    /// examples or showing it on an unconfirmed read.
    pub fn with_empty_icon(mut self, icon: fn() -> ImageSrc) -> Self {
        self.empty_icon = Some(icon);
        self
    }

    pub fn intent_dispatch(&self) -> Rc<dyn Fn(Intent)> {
        let send = self.dispatch.clone();
        let scope = self.scope.clone();
        Rc::new(move |action| {
            send(ScopedIntent {
                scope: scope.clone(),
                action,
            })
        })
    }
}

fn rail(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let account = ui.intent_dispatch();
    let settings = ui.intent_dispatch();
    let resolver = ui.resolve_asset;
    let mut bar = view()
        .items_center()
        .gap(px(13.))
        .pt(px(18.))
        .pb(px(24.))
        .w(|| px(rail_width()))
        .style_when(narrow, |s| {
            s.flex_row().w_full().justify_around().p(px(6.)).gap(px(0.))
        })
        .bg(rgb(SURFACE))
        .child(when(|| !narrow(), || view().mb(px(19.)).child(brand())));
    for (name, symbol, page) in [
        ("消息", Icon::Chat, Destination::Messages),
        ("会议", Icon::Video, Destination::Meetings),
        ("通讯录", Icon::Users, Destination::Contacts),
        ("文件", Icon::Folder, Destination::Files),
    ] {
        let send = ui.intent_dispatch();
        let active = page == Destination::Contacts;
        bar = bar.child(
            crate::low_window_probe!(name, button())
                .on_press(move || send(Intent::Navigate(page)))
                .accessibility_label(crate::lang::known_a11y(name))
                .w(|| px(crate::lang::navigation_button_width()))
                .h(px(61.))
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .bg(rgb(if active { GOLD } else { SURFACE }))
                .hover(|s| s.opacity(0.9))
                .child(
                    view()
                        .w(px(24.))
                        .h(px(24.))
                        .style_when(narrow, |s| s.translate_y(px(-3.)))
                        .child(glyph(
                            symbol,
                            24.,
                            if active { "#202127" } else { "#60636e" },
                        )),
                )
                .child(
                    crate::locale_label_probe!(name, text(crate::lang::known_label(name)))
                        .text_size(px(12.))
                        .text_color(rgb(if active { 0x202127 } else { 0x60636e }))
                        .style_when(active, |s| s.font_weight(FontWeight::SEMIBOLD)),
                )
                .child(when(
                    move || {
                        page == Destination::Messages
                            && data.get().unread_total.is_some_and(|n| n > 0)
                    },
                    move || {
                        view()
                            .absolute()
                            .top(px(-4.))
                            .right(px(-3.))
                            .rounded_full()
                            .border_2()
                            .border_color(rgb(SURFACE))
                            .child(badge(move || {
                                data.get()
                                    .unread_total
                                    .map(|n| n.to_string())
                                    .unwrap_or_default()
                            }))
                    },
                )),
        );
    }
    bar.child(when(|| !narrow(), || view().flex_1()))
        .child(
            crate::low_window_probe!("设置", button())
                .accessibility_label(crate::lang::known_a11y("设置"))
                .on_press(move || settings(Intent::Navigate(Destination::Settings)))
                .w(px(44.))
                .h(px(44.))
                .mb(px(4.))
                .rounded(px(12.))
                .items_center()
                .justify_center()
                .child(glyph(Icon::Settings, 24., "#484c55")),
        )
        .child(when(
            || !narrow(),
            move || {
                let send = account.clone();
                button()
                    .accessibility_label(move || {
                        Some(SharedString::from(
                            if data.get().scope.provenance == Provenance::Live {
                                crate::lang::known("账号和工作区")
                            } else {
                                crate::lang::known("个人资料")
                            },
                        ))
                    })
                    .on_press(move || {
                        let current = data.get_untracked();
                        send(if current.scope.provenance == Provenance::Live {
                            Intent::OpenAccount
                        } else {
                            Intent::OpenProfile(current.account.id)
                        });
                    })
                    .child(
                        view()
                            .child(avatar(
                                move || {
                                    let account = data.get().account;
                                    (account.name, account.picture)
                                },
                                resolver,
                                42.,
                                21.,
                            ))
                            .child(when(
                                move || data.get().account_online == Some(true),
                                || {
                                    view()
                                        .absolute()
                                        .right(px(-1.))
                                        .bottom(px(0.))
                                        .w(px(13.))
                                        .h(px(13.))
                                        .rounded_full()
                                        .border_2()
                                        .border_color(rgb(SURFACE))
                                        .bg(rgb(0x33be82))
                                },
                            )),
                    )
            },
        ))
        .child(
            view()
                .absolute()
                .top(px(0.))
                .bottom(px(0.))
                .right(px(0.))
                .w(px(1.))
                .bg(rgb(0xeaeaec)),
        )
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let scope = ui.scope.clone();
    view().flex_1().child(
        when(
            move || data.get().valid_for(&scope),
            move || screen_inner(ui.clone()),
        )
        .otherwise(|| {
            text(crate::lang::known_label(
                "当前通讯录范围已失效，请重新打开。",
            ))
            .text_color(rgb(MUTED))
            .p_3()
        }),
    )
}

fn screen_inner(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let desktop = ui.clone();
    let mobile = ui.clone();
    let dismiss = ui.intent_dispatch();
    view()
        .flex_1()
        .bg(rgb(0xffffff))
        .text_color(rgb(INK))
        .child(when(
            move || data.get().scope.provenance == Provenance::Example,
            preview_mark,
        ))
        .child(
            view()
                .flex_1()
                .flex_row()
                .child(when(|| !narrow(), move || rail(desktop.clone())))
                .child(directory::directory(ui)),
        )
        .child(when(
            || narrow() && keyboard_height().0 == 0.,
            move || rail(mobile.clone()),
        ))
        .child(when(
            move || data.get().notice.is_some(),
            move || {
                let dismiss = dismiss.clone();
                view()
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .p_3()
                    .bg(rgb(TINT))
                    .child(
                        text(move || data.get().notice.unwrap_or_default())
                            .flex_1()
                            .text_size(px(13.)),
                    )
                    .child(
                        button()
                            .on_press(move || dismiss(Intent::DismissNotice))
                            .px_2()
                            .py_1()
                            .rounded(px(8.))
                            .bg(rgb(GOLD))
                            .child(text(crate::lang::known_label("关闭")).text_size(px(13.))),
                    )
            },
        ))
}
