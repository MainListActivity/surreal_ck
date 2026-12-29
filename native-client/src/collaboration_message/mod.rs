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

use model::{Intent, Provenance, ScreenData, Tool};
use parts::*;

/// Maps an opaque, already-authorized presentation reference to a local source.
/// The preview resolver only knows its bundled synthetic assets.
pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<ScreenData>,
    pub dispatch: Rc<dyn Fn(Intent)>,
    pub resolve_asset: AssetResolver,
}

fn rail(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let mut bar = view()
        .items_center()
        .gap(px(13.))
        .pt(px(18.))
        .pb(px(24.))
        .w(|| px(if compact() { 72. } else { 84. }))
        .style_when(narrow, |s| s.flex_row().w_full().justify_around().py_1().gap(px(0.)))
        .bg(rgb(SURFACE))
        .child(when(|| !narrow(), || view().mb_4().child(brand(46.))));
    for (name, symbol, tool) in [
        ("消息", Icon::Chat, None),
        ("会议", Icon::Video, Some(Tool::Meetings)),
        ("通讯录", Icon::Users, Some(Tool::Contacts)),
        ("文件", Icon::Folder, Some(Tool::Files)),
    ] {
        let dispatch = ui.dispatch.clone();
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
                .bg(if tool.is_none() { rgb(GOLD) } else { rgb(SURFACE) })
                .hover(|s| s.opacity(0.9))
                .child(glyph(symbol, 24.))
                .child(text(name).text_size(px(12.)))
                .child(when(
                    move || {
                        tool.is_none() && data.get().unread_total().is_some_and(|n| n > 0)
                    },
                    move || {
                        view()
                            .absolute()
                            .top(px(-3.))
                            .right(px(-2.))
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
    let profile = ui.dispatch.clone();
    let resolver = ui.resolve_asset;
    bar.child(when(|| !narrow(), || view().flex_1()))
        .child(icon_button(
            "设置",
            Icon::Settings,
            &ui,
            Intent::OpenTool(Tool::Settings),
        ))
        .child(
            button()
                .accessibility_label("个人资料")
                .on_press(move || profile(Intent::OpenTool(Tool::Profile)))
                .child(avatar(
                    move || {
                        let account = data.get().account;
                        (account.name, account.picture)
                    },
                    resolver,
                    42.,
                )),
        )
}

fn thread(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let history_ui = ui.clone();
    view()
        .flex_1()
        .min_w(px(0.))
        .child(chat_header::header(&ui))
        .child(chat_header::announcement(&ui))
        .child(message_bubble::history(history_ui))
        .child(
            view()
                .style_when(move || data.get().selected().is_none(), |style| style.hidden())
                .child(composer::composer(&ui)),
        )
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let desktop_rail = ui.clone();
    let directory = ui.clone();
    let chat = ui.clone();
    let mobile_rail = ui.clone();
    let dismiss = ui.dispatch.clone();
    view()
        .flex_1()
        .bg(rgb(0xffffff))
        .text_color(rgb(INK))
        .child(when(
            move || data.get().provenance == Provenance::Example,
            || {
                view()
                    .w_full()
                    .items_center()
                    .justify_center()
                    .px_2()
                    .py_1()
                    .bg(rgb(0xffe7a2))
                    .child(
                        text("设计预览 · 合成数据 · 不连接真实会话")
                            .text_size(px(12.))
                            .font_weight(FontWeight::SEMIBOLD),
                    )
            },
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
            move || narrow() && !data.get().mobile_thread,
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
