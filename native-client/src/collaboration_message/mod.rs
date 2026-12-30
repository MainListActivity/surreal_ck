//! Native message-screen presentation. No business service, credentials or storage.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

pub mod model;

mod chat_header;
mod composer;
mod empty_state;
mod message_bubble;
mod parts;
mod session_list;

use model::{Intent, Provenance, ScopedIntent, ScreenData, ScreenScope, Tool};
use parts::*;

/// Maps an opaque, already-authorized presentation reference to a local source.
/// The preview resolver only knows its bundled synthetic assets.
pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<ScreenData>,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    pub resolve_asset: AssetResolver,
    history_cap: Option<fn() -> Points>,
    scope: ScreenScope,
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
            history_cap: None,
            scope,
        }
    }

    /// Retain the formal host's existing narrow-keyboard history reservation.
    /// Independent design examples do not have a host cap.
    pub fn with_history_cap(mut self, cap: fn() -> Points) -> Self {
        self.history_cap = Some(cap);
        self
    }

    /// Bind every UI intent to the mount that created it. The host must reject
    /// a stale scope/generation before handling either reads or writes.
    pub fn intent_dispatch(&self) -> Rc<dyn Fn(Intent)> {
        let dispatch = self.dispatch.clone();
        let scope = self.scope.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                action,
            })
        })
    }
}

fn rail(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let mut bar = view()
        .items_center()
        .gap(px(13.))
        .pt(px(18.))
        .pb(px(24.))
        .w(move || px(if compact(data) { 72. } else { 84. }))
        .style_when(narrow, |s| {
            s.flex_row().w_full().justify_around().p(px(6.)).gap(px(0.))
        })
        .bg(rgb(SURFACE))
        .child(when(|| !narrow(), || view().mb(px(19.)).child(brand(46.))));
    for (name, symbol, tool) in [
        ("消息", Icon::Chat, None),
        ("会议", Icon::Video, Some(Tool::Meetings)),
        ("通讯录", Icon::Users, Some(Tool::Contacts)),
        ("文件", Icon::Folder, Some(Tool::Files)),
    ] {
        let dispatch = ui.intent_dispatch();
        bar = bar.child(
            button()
                .on_press(move || {
                    if let Some(tool) = tool {
                        dispatch(Intent::OpenTool(tool));
                    } else {
                        dispatch(Intent::BackToList);
                    }
                })
                .accessibility_label(name)
                .w(px(58.))
                .h(px(61.))
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .bg(if tool.is_none() {
                    rgb(GOLD)
                } else {
                    rgb(SURFACE)
                })
                .hover(|s| s.opacity(0.9))
                .child(
                    view()
                        .w(px(24.))
                        .h(px(24.))
                        .style_when(narrow, |s| s.translate_y(px(-3.)))
                        .child(glyph_tint(
                            symbol,
                            24.,
                            if tool.is_none() { "#202127" } else { "#60636e" },
                        )),
                )
                .child(
                    text(name)
                        .text_size(px(12.))
                        .text_color(if tool.is_none() {
                            rgb(0x202127)
                        } else {
                            rgb(0x60636e)
                        })
                        .style_when(tool.is_none(), |s| s.font_weight(FontWeight::SEMIBOLD)),
                )
                .child(when(
                    move || tool.is_none() && data.get().unread_total().is_some_and(|n| n > 0),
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
                                    .unread_total()
                                    .map(|n| n.to_string())
                                    .unwrap_or_default()
                            }))
                    },
                )),
        );
    }
    let profile = ui.intent_dispatch();
    let settings = ui.intent_dispatch();
    let resolver = ui.resolve_asset;
    bar.child(when(|| !narrow(), || view().flex_1()))
        .child(
            button()
                .accessibility_label("设置")
                .on_press(move || settings(Intent::OpenTool(Tool::Settings)))
                .w(px(44.))
                .h(px(44.))
                .mb(px(4.))
                .rounded(px(12.))
                .items_center()
                .justify_center()
                .child(glyph(Icon::Settings, 24.)),
        )
        .child(when(
            || !narrow(),
            move || {
                let profile = profile.clone();
                button()
                    .accessibility_label("个人资料")
                    .on_press(move || profile(Intent::OpenTool(Tool::Profile)))
                    .child(
                        view()
                            .child(avatar_circle(
                                move || {
                                    let account = data.get().account;
                                    (account.name, account.picture)
                                },
                                resolver,
                                42.,
                            ))
                            // Display the design's dot only in the explicitly marked
                            // sample. A live green presence requires a real source.
                            .child(when(
                                move || data.get().scope.provenance == Provenance::Example,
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
}

fn thread(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let selected_ui = ui.clone();
    view()
        .flex_1()
        .min_w(px(0.))
        .child(each(
            move || data.get().selected_id.into_iter().collect::<Vec<_>>(),
            |id| id.clone(),
            move |id, _| {
                let conversation = id.get_untracked();
                view()
                    .flex_1()
                    .min_w(px(0.))
                    .child(chat_header::header(&selected_ui))
                    .child(chat_header::announcement(&selected_ui))
                    .child(message_bubble::history(
                        selected_ui.clone(),
                        conversation.clone(),
                    ))
                    .child(composer::composer(&selected_ui, conversation))
            },
        ))
        .child(when(
            move || data.get().selected_id.is_none(),
            move || {
                let ui = ui.clone();
                view()
                    .flex_1()
                    .child(chat_header::header(&ui))
                    .child(empty_state::message(
                        || "选择一段会话".to_owned(),
                        || false,
                        model::ReadTarget::Conversations,
                        ui.clone(),
                    ))
                    .child(when(
                        move || data.get().scope.provenance == Provenance::Live,
                        move || {
                            let send = ui.intent_dispatch();
                            button()
                                .on_press(move || send(Intent::OpenTool(Tool::NewConversation)))
                                .self_center()
                                .mb(px(24.))
                                .px_4()
                                .py_3()
                                .rounded(px(10.))
                                .bg(rgb(GOLD))
                                .child(text("打开连接设置"))
                        },
                    ))
            },
        ))
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let scope = ui.scope.clone();
    view().flex_1().child(
        when(
            move || data.get().scope == scope && data.get().account.id == scope.account_id,
            move || screen_inner(ui.clone()),
        )
        .otherwise(|| {
            text("当前会话范围已失效，请重新打开消息。")
                .text_color(rgb(MUTED))
                .p_3()
        }),
    )
}

fn screen_inner(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let desktop_rail = ui.clone();
    let directory = ui.clone();
    let chat = ui.clone();
    let mobile_rail = ui.clone();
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
                .child(when(|| !narrow(), move || rail(desktop_rail.clone())))
                .child(when(
                    move || !narrow() || !data.get().mobile_thread,
                    move || {
                        view()
                            .w(|| {
                                if narrow() {
                                    window().width
                                } else {
                                    px((window().width.0 * 0.24).clamp(300., 372.))
                                }
                            })
                            .style_when(narrow, |s| s.flex_1())
                            .border_r_1()
                            .border_color(rgb(LINE))
                            .child(session_list::list(directory.clone()))
                    },
                ))
                .child(when(
                    move || !narrow() || data.get().mobile_thread,
                    move || thread(chat.clone()),
                )),
        )
        .child(when(
            move || {
                narrow()
                    && !data.get().mobile_thread
                    && (data.get().scope.provenance == Provenance::Example
                        || keyboard_height().0 == 0.)
            },
            move || rail(mobile_rail.clone()),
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
                            .child(text("关闭").text_size(px(13.))),
                    )
            },
        ))
}
