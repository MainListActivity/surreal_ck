//! The confirmed local transfer index is metadata only. It has no path,
//! attachment/message identity, preview, download, or file-operation action.
use super::parts::*;
use nsh_base::{button, input};
use nsh_core::prelude::*;
use std::rc::Rc;
use std::time::SystemTime;

pub const SCOPE_NOTE: &str = "仅显示启用后在本机确认完成的私聊文件传输，不代表文件仍在本机。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Unavailable,
    Loading,
    Ready,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub id: String,
    pub conversation: String,
    pub transfer_id: String,
    pub peer: String,
    pub peer_name: Option<String>,
    pub name: String,
    pub size: u64,
    pub sent: bool,
    pub at: SystemTime,
}

impl Record {
    fn direction(&self) -> &'static str {
        if self.sent {
            "发送已确认"
        } else {
            "接收已保存"
        }
    }

    fn size_label(&self) -> String {
        // An exact count, not a rounded transfer progress estimate.
        format!("{} 字节 · {}", self.size, self.direction())
    }
    fn size_label_for(&self, english: bool) -> String {
        if english {
            format!(
                "{} bytes · {}",
                self.size,
                crate::lang::known_for(true, self.direction())
            )
        } else {
            self.size_label()
        }
    }

    fn pdf(&self) -> bool {
        self.name.to_lowercase().ends_with(".pdf")
    }

    fn image(&self) -> bool {
        let name = self.name.to_lowercase();
        [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]
            .iter()
            .any(|extension| name.ends_with(*extension))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    pub phase: Phase,
    pub can_query: bool,
    pub query: String,
    pub rows: Vec<Record>,
    pub has_snapshot: bool,
    pub has_next: bool,
    pub error: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            phase: Phase::Unavailable,
            can_query: false,
            query: String::new(),
            rows: Vec::new(),
            has_snapshot: false,
            has_next: false,
            error: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Search(String),
    Refresh,
    More,
}

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<State>,
    dispatch: Rc<dyn Fn(Action)>,
}

impl Presentation {
    pub fn new(data: Signal<State>, dispatch: Rc<dyn Fn(Action)>) -> Self {
        Self { data, dispatch }
    }
}

pub fn search_box(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let send = ui.dispatch.clone();
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .px_3()
        .h(px(39.))
        .rounded(px(11.))
        .bg(rgb(SURFACE))
        .child(glyph(Icon::Search, 17., "#838891"))
        .child(
            when(
                move || data.get().can_query,
                move || {
                    let send = send.clone();
                    input()
                        .test_id("confirmed-file-search")
                        .placeholder(crate::lang::known_label("搜索文件"))
                        .value(move || data.get().query)
                        .on_change(move |value: &str| send(Action::Search(value.into())))
                        .flex_1()
                        .text_size(px(14.))
                },
            )
            .otherwise(|| {
                text(crate::lang::known_label("当前文件索引不可查询"))
                    .text_size(px(14.))
                    .text_color(rgb(MUTED))
            }),
        )
}

fn row_icon(row: ReadSignal<Record>) -> impl IntoElement {
    view()
        .w(px(37.))
        .h(px(43.))
        .items_center()
        .justify_center()
        .rounded(px(8.))
        .bg(move || {
            rgb(if row.get().image() {
                0x5295ee
            } else {
                0xff6260
            })
        })
        .child(
            when(
                move || row.get().image(),
                || glyph(Icon::Image, 24., "#ffffff"),
            )
            .otherwise(|| glyph(Icon::Paper, 24., "#ffffff")),
        )
        .child(when(
            move || row.get().pdf(),
            || {
                view()
                    .absolute()
                    .bottom(px(6.))
                    .left(px(0.))
                    .right(px(0.))
                    .items_center()
                    .child(
                        view().bg(rgb(0xff6260)).child(
                            text("PDF")
                                .text_size(px(10.))
                                .line_height(px(11.))
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(0xffffff)),
                        ),
                    )
            },
        ))
}

fn card(row: ReadSignal<Record>) -> impl IntoElement {
    // Deliberately a view, not a disabled or hidden file-open button.
    // The receipt says nothing about whether a path still exists.
    view()
        .flex_row()
        .items_center()
        .gap(|| px(if narrow() { 5. } else { 14. }))
        .pl(|| px(if narrow() { 9. } else { 15. }))
        .pr(px(12.))
        .min_h(|| px(if window().height.0 <= 872. { 63. } else { 71. }))
        .py(px(9.))
        .w_full()
        .rounded(px(13.))
        .border_1()
        .border_color(rgb(0xe5e6ea))
        .bg(rgb(0xffffff))
        .child(row_icon(row))
        .child(
            view()
                .flex_1()
                .min_w(px(0.))
                .gap(px(3.))
                .child(
                    text(move || row.get().name)
                        .text_size(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .line_height(px(21.)),
                )
                .child(
                    text(move || row.get().size_label_for(crate::lang::english()))
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(rgb(0x888c96)),
                )
                .child(
                    text(move || {
                        format!(
                            "{} · {}",
                            crate::lang::copy("确认时间", "Confirmed at"),
                            crate::local_time::display_unconfirmed(
                                crate::lang::english(),
                                crate::local_time::confirmed_label(row.get().at)
                            )
                        )
                    })
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(0x888c96)),
                ),
        )
}

pub fn contents(ui: Presentation, side: bool) -> impl IntoElement {
    let data = ui.data;
    let retry = ui.dispatch.clone();
    let more = ui.dispatch.clone();
    view()
        .gap(px(if side { 6. } else { 14. }))
        .child(
            text(crate::lang::known_label(SCOPE_NOTE))
                .text_size(px(12.))
                .line_height(px(18.))
                .text_color(rgb(MUTED)),
        )
        .child(when(
            move || data.get().phase != Phase::Ready,
            move || {
                view()
                    .gap_1()
                    .child(
                        text(move || {
                            let s = data.get();
                            let message = match s.phase {
                                Phase::Unavailable => s.error.unwrap_or_else(|| {
                                    crate::lang::known("文件索引暂未开通。").into()
                                }),
                                Phase::Loading => crate::lang::known("正在读取文件索引…").into(),
                                Phase::Failed => s.error.unwrap_or_else(|| {
                                    crate::lang::known("文件索引读取失败，请重新查询。").into()
                                }),
                                Phase::Ready => String::new(),
                            };
                            crate::lang::display_status(crate::lang::english(), &message)
                        })
                        .text_size(px(13.))
                        .text_color(rgb(MUTED)),
                    )
                    .child(when(
                        move || data.get().has_snapshot,
                        || {
                            text(crate::lang::known_label(
                                "已保留上次成功记录 · 可能不是最新",
                            ))
                            .text_size(px(12.))
                            .text_color(rgb(MUTED))
                        },
                    ))
            },
        ))
        .child(when(
            move || {
                let s = data.get();
                s.phase == Phase::Ready && s.rows.is_empty()
            },
            move || {
                view().items_center().p_3().child(
                    text(move || {
                        if data.get().query.trim().is_empty() {
                            crate::lang::known("暂无已确认完成的文件传输")
                        } else {
                            crate::lang::known("没有匹配的文件传输")
                        }
                    })
                    .text_size(px(14.))
                    .text_color(rgb(MUTED)),
                )
            },
        ))
        .child(each(
            move || data.get().rows,
            |row| row.id.clone(),
            move |row, _| {
                view()
                    .gap(px(12.))
                    .child(when(
                        move || !side,
                        move || {
                            view().h(px(21.)).justify_center().child(
                                text(move || {
                                    row.get().peer_name.unwrap_or_else(|| {
                                        crate::lang::known("私聊成员名称未提供").into()
                                    })
                                })
                                .font_weight(FontWeight::MEDIUM)
                                .text_size(px(14.))
                                .line_height(px(21.))
                                .text_color(rgb(0x7c818b))
                                .truncate(),
                            )
                        },
                    ))
                    .child(card(row))
            },
        ))
        .child(when(
            move || data.get().phase == Phase::Ready && data.get().has_next,
            move || {
                let more = more.clone();
                button()
                    .accessibility_label(crate::lang::known_a11y("加载更多文件记录"))
                    .on_press(move || more(Action::More))
                    .h(px(44.))
                    .items_center()
                    .justify_center()
                    .rounded(px(9.))
                    .bg(rgb(SURFACE))
                    .child(text(crate::lang::known_label("加载更多")).text_size(px(13.)))
            },
        ))
        .child(when(
            move || {
                let current = data.get();
                current.can_query
                    && matches!(
                        current.phase,
                        Phase::Ready | Phase::Failed | Phase::Unavailable
                    )
            },
            move || {
                let retry = retry.clone();
                button()
                    .accessibility_label(crate::lang::known_a11y("重新查询文件记录"))
                    .on_press(move || retry(Action::Refresh))
                    .h(px(44.))
                    .items_center()
                    .justify_center()
                    .rounded(px(9.))
                    .bg(rgb(TINT))
                    .child(
                        text(move || {
                            if data.get().phase == Phase::Ready {
                                crate::lang::known("重新查询")
                            } else {
                                crate::lang::known("重试")
                            }
                        })
                        .text_size(px(13.)),
                    )
            },
        ))
}
