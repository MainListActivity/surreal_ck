use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{FileKind, Intent, Provenance, ScreenData},
    parts::*,
};

fn compact(data: Signal<ScreenData>) -> bool {
    let sample = if data.get().scope.provenance == Provenance::Example {
        22.
    } else {
        0.
    };
    window().width.0 <= 1140. || window().height.0 - sample <= 850.
}

pub fn file_list(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let query = ui.intent_dispatch();
    let preview = ui.intent_dispatch();
    let download = ui.intent_dispatch();
    let retry = ui.intent_dispatch();
    let retry_old = ui.intent_dispatch();
    let transfers = ui.intent_dispatch();
    scroll().keyboard_taps(KeyboardTaps::Handled).flex_1().child(
        view()
            .w_full()
            .items_center()
            .pt(page_padding)
            .pb(page_padding)
            .child(
                view()
                    .w(page_width)
                    .child(
                        view()
                            .h(px(36.))
                            .justify_center()
                            .mb(px(24.))
                            .translate_y(px(-2.))
                            .child(
                                text("文件")
                                    .text_size(px(24.))
                                    .line_height(px(36.))
                                    .font_weight(FontWeight::BOLD),
                            ),
                    )
                    .child(
                        view()
                            .flex_row()
                            .items_center()
                            .gap_2()
                            .px_3()
                            .h(px(39.))
                            .mb(px(24.))
                            .rounded(px(11.))
                            .bg(rgb(SURFACE))
                            .child(glyph(Icon::Search, 17., "#838891"))
                            .child(when(
                                move || data.get().can_search(),
                                move || {
                                    let query = query.clone();
                                    input()
                                        .value(move || data.get().query)
                                        .on_change(move |value: &str| {
                                            query(Intent::Search(value.to_owned()))
                                        })
                                        .placeholder("搜索文件")
                                        .flex_1()
                                        .text_size(px(14.))
                                },
                            ).otherwise(|| {
                                text("文件汇总搜索暂未开通")
                                    .flex_1()
                                    .text_size(px(14.))
                                    .text_color(rgb(MUTED))
                            })),
                    )
                    .child(when(
                        move || data.get().has_old_data(),
                        move || {
                            let send = retry_old.clone();
                            view()
                                .flex_row()
                                .items_center()
                                .gap_2()
                                .py_2()
                                .child(
                                    text("显示上次读取的文件列表 · 可能不是最新")
                                        .text_size(px(13.))
                                        .text_color(rgb(MUTED))
                                        .flex_1(),
                                )
                                .child(when(
                                    move || data.get().can_retry(),
                                    move || {
                                        let send = send.clone();
                                        button()
                                            .on_press(move || send(Intent::ReadAgain))
                                            .px_3()
                                            .py_1()
                                            .rounded(px(8.))
                                            .bg(rgb(TINT))
                                            .child(text("重试").text_size(px(13.)))
                                    },
                                ))
                        },
                    ))
                    .child(when(
                        move || data.get().visible().is_empty(),
                        move || {
                            let send = retry.clone();
                            view()
                                .items_center()
                                .gap_2()
                                .p_3()
                                .child(
                                    text(move || data.get().empty_label().to_owned())
                                        .text_size(px(14.))
                                        .text_color(rgb(MUTED)),
                                )
                                .child(when(
                                    move || data.get().can_retry() && !data.get().has_old_data(),
                                    move || {
                                        let send = send.clone();
                                        button()
                                            .on_press(move || send(Intent::ReadAgain))
                                            .px_3()
                                            .py_1()
                                            .rounded(px(8.))
                                            .bg(rgb(TINT))
                                            .child(text("重试").text_size(px(13.)))
                                    },
                                ))
                        },
                    ))
                    .child(when(
                        move || data.get().current_transfer.is_some(),
                        move || {
                            let send = transfers.clone();
                            view()
                                .w_full()
                                .gap_3()
                                .p_4()
                                .rounded(px(12.))
                                .border_1()
                                .border_color(rgb(0xe5e6ea))
                                .child(text("当前会话文件传输").font_weight(FontWeight::MEDIUM))
                                .child(
                                    text(move || {
                                        data.get().current_transfer
                                            .map_or("当前文件通道状态未确认。", |state| state.label())
                                    })
                                    .text_size(px(14.))
                                    .text_color(rgb(MUTED)),
                                )
                                .child(
                                    text("在消息中连接成员，在会话下方选择文件或确认接收。桌面单文件上限 1 GiB，Android 上限 256 MiB。")
                                        .text_size(px(13.))
                                        .text_color(rgb(MUTED)),
                                )
                                .child(
                                    button()
                                        .accessibility_label("前往消息收发文件")
                                        .on_press(move || send(Intent::Navigate(super::model::Destination::Messages)))
                                        .min_h(px(44.))
                                        .px_3()
                                        .rounded(px(9.))
                                        .bg(rgb(GOLD))
                                        .items_center()
                                        .justify_center()
                                        .child(text("前往消息收发文件").text_size(px(14.))),
                                )
                        },
                    ))
                    .child(view().gap(px(22.)).child(each(
                        move || data.get().visible(),
                        |file| file.id.clone(),
                        move |file, _| {
                            let open = preview.clone();
                            let save = download.clone();
                            view()
                                .child(
                                    view().h(px(21.)).mb(px(12.)).justify_center().child(
                                        text(move || {
                                            file.get()
                                                .conversation_name
                                                .unwrap_or_else(|| "会话名称未提供".into())
                                        })
                                        .text_size(px(14.))
                                        .font_weight(FontWeight::MEDIUM)
                                        .line_height(px(21.))
                                        .text_color(rgb(0x7c818b))
                                        .truncate(),
                                    ),
                                )
                                .child(
                                    view()
                                        .flex_row()
                                        .items_center()
                                        .gap(|| px(if narrow() { 5. } else { 14. }))
                                        .pl(|| px(if narrow() { 9. } else { 15. }))
                                        .pr(|| px(if narrow() { 9. } else { 12. }))
                                        .h(move || px(if compact(data) { 63. } else { 71. }))
                                        .w_full()
                                        .rounded(px(13.))
                                        .border_1()
                                        .border_color(rgb(0xe5e6ea))
                                        .bg(rgb(0xffffff))
                                        .shadow([BoxShadow {
                                            offset_x: px(0.),
                                            offset_y: px(2.),
                                            blur: px(4.),
                                            spread: px(0.),
                                            color: rgba(0x10121703).into(),
                                            inset: false,
                                        }])
                                        .child(
                                            button()
                                                .accessibility_label("预览文件")
                                                .on_press(move || {
                                                    let id = file.get_untracked().id;
                                                    if data.get_untracked().can_open(&id, false) {
                                                        open(Intent::Preview(id));
                                                    }
                                                })
                                                .disabled(move || {
                                                    !data.get().can_open(&file.get().id, false)
                                                })
                                                .flex_row()
                                                .items_center()
                                                .flex_1()
                                                .min_w(px(0.))
                                                .gap_3()
                                                .child(
                                                    view()
                                                        .w(px(37.))
                                                        .h(px(43.))
                                                        .items_center()
                                                        .justify_center()
                                                        .rounded(px(8.))
                                                        .bg(move || {
                                                            rgb(
                                                                if file.get().kind
                                                                    == FileKind::Image
                                                                {
                                                                    0x5295ee
                                                                } else {
                                                                    0xff6260
                                                                },
                                                            )
                                                        })
                                                        .child(
                                                            when(
                                                                move || {
                                                                    file.get().kind
                                                                        == FileKind::Image
                                                                },
                                                                || {
                                                                    glyph(
                                                                        Icon::Image,
                                                                        24.,
                                                                        "#ffffff",
                                                                    )
                                                                },
                                                            )
                                                            .otherwise(|| {
                                                                glyph(
                                                                    Icon::Paper,
                                                                    24.,
                                                                    "#ffffff",
                                                                )
                                                            }),
                                                        )
                                                        .child(when(
                                                            move || {
                                                                file.get().kind == FileKind::Pdf
                                                            },
                                                            || {
                                                                view()
                                                                    .absolute()
                                                                    .bottom(px(6.))
                                                                    .left(px(0.))
                                                                    .right(px(0.))
                                                                    .items_center()
                                                                    .child(
                                                                        view()
                                                                            .bg(rgb(0xff6260))
                                                                            .child(
                                                                                text("PDF")
                                                                                    .text_size(px(10.))
                                                                                    .line_height(px(11.))
                                                                                    .font_weight(FontWeight::BOLD)
                                                                                    .text_color(rgb(0xffffff)),
                                                                            ),
                                                                    )
                                                            },
                                                        )),
                                                )
                                                .child(
                                                    view()
                                                        .flex_1()
                                                        .min_w(px(0.))
                                                        .gap(px(3.))
                                                        .child(
                                                            text(move || file.get().file_name)
                                                                .truncate()
                                                                .text_size(px(14.))
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .line_height(px(21.)),
                                                        )
                                                        .child(
                                                            text(move || {
                                                                file.get()
                                                                    .size_label
                                                                    .unwrap_or_else(|| {
                                                                        "大小未提供".into()
                                                                    })
                                                            })
                                                            .text_size(px(12.))
                                                            .line_height(px(18.))
                                                            .text_color(rgb(0x888c96)),
                                                        ),
                                                ),
                                        )
                                        .child(
                                            button()
                                                .accessibility_label("下载文件")
                                                .on_press(move || {
                                                    let id = file.get_untracked().id;
                                                    if data.get_untracked().can_open(&id, true) {
                                                        save(Intent::Download(id));
                                                    }
                                                })
                                                .disabled(move || {
                                                    !data.get().can_open(&file.get().id, true)
                                                })
                                                .items_center()
                                                .justify_center()
                                                .w(px(32.))
                                                .h(px(32.))
                                                .rounded_full()
                                                .bg(rgb(SURFACE))
                                                .hover(|s| s.bg(rgb(0xffec9b)))
                                                .child(glyph(Icon::Download, 17., "#484c55")),
                                        ),
                                )
                                .child(when(
                                    move || file.get().status_label().is_some(),
                                    move || {
                                        text(move || file.get().status_label().unwrap_or_default())
                                            .text_color(rgb(MUTED))
                                            .text_size(px(13.))
                                            .pt(px(4.))
                                    },
                                ))
                        },
                    ))),
            ),
    )
}
