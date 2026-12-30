use nsh_base::button;
use nsh_core::prelude::*;

use super::{Presentation, model::Intent, parts::*};
use crate::collaboration_message::model::{AttachmentKind, Provenance, ReadPhase};

pub fn files(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let preview = ui.intent_dispatch();
    let download = ui.intent_dispatch();
    view()
        .gap(px(6.))
        .child(when(
            move || {
                let state = data.get();
                state.files.phase == ReadPhase::Ready && state.display_files().is_empty()
            },
            || {
                view()
                    .items_center()
                    .pt(px(39.))
                    .child(text("暂无文件").text_size(px(14.)).text_color(rgb(MUTED)))
            },
        ))
        .child(when(
            move || {
                let state = data.get();
                state.scope.provenance == Provenance::Live
                    && state.files.phase == ReadPhase::Unavailable
            },
            || {
                view().gap_2().px_2().child(
                    text("请关闭侧栏，使用消息中的文件收发入口。")
                        .text_size(px(13.))
                        .text_color(rgb(MUTED)),
                )
            },
        ))
        .child(each(
            move || data.get().display_files(),
            |row| row.reference.clone(),
            move |row, _| {
                let open = preview.clone();
                let save = download.clone();
                let fresh = move || data.get().files.phase == ReadPhase::Ready;
                let compact = move || {
                    let height = window().height.0
                        - if data.get().scope.provenance == Provenance::Example {
                            22.
                        } else {
                            0.
                        };
                    height <= 850.
                };
                view()
                    .flex_row()
                    .items_center()
                    .gap(|| px(if narrow() { 5. } else { 14. }))
                    .pl(|| px(if narrow() { 9. } else { 15. }))
                    .pr(|| px(if narrow() { 9. } else { 12. }))
                    .h(move || px(if compact() { 63. } else { 71. }))
                    .w_full()
                    .rounded(px(13.))
                    .border_1()
                    .border_color(rgb(0xe5e6ea))
                    .bg(rgb(0xffffff))
                    .child(
                        button()
                            .accessibility_label("预览会话文件")
                            .on_press(move || {
                                let file = row.get_untracked();
                                if fresh() && file.can_open {
                                    open(Intent::PreviewFile(file.reference));
                                }
                            })
                            .disabled(move || !fresh() || !row.get().can_open)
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
                                        rgb(if row.get().kind == AttachmentKind::Image {
                                            0x5295ee
                                        } else {
                                            0xff6260
                                        })
                                    })
                                    .child(
                                        when(
                                            move || row.get().kind == AttachmentKind::Image,
                                            || glyph(Icon::Image, 24., "#ffffff"),
                                        )
                                        .otherwise(|| glyph(Icon::Paper, 24., "#ffffff")),
                                    )
                                    .child(when(
                                        move || row.get().kind == AttachmentKind::Pdf,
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
                                    )),
                            )
                            .child(
                                view()
                                    .flex_1()
                                    .min_w(px(0.))
                                    .gap(px(3.))
                                    .child(
                                        text(move || row.get().name)
                                            .truncate()
                                            .text_size(px(14.))
                                            .font_weight(FontWeight::MEDIUM)
                                            .line_height(px(21.)),
                                    )
                                    .child(
                                        text(move || {
                                            row.get()
                                                .size_label
                                                .unwrap_or_else(|| "大小未提供".into())
                                        })
                                        .text_size(px(12.))
                                        .line_height(px(18.))
                                        .text_color(rgb(0x888c96)),
                                    ),
                            ),
                    )
                    .child(
                        button()
                            .accessibility_label("下载会话文件")
                            .on_press(move || {
                                let file = row.get_untracked();
                                if fresh() && file.can_download {
                                    save(Intent::DownloadFile(file.reference));
                                }
                            })
                            .disabled(move || !fresh() || !row.get().can_download)
                            .items_center()
                            .justify_center()
                            .w(px(32.))
                            .h(px(32.))
                            .rounded_full()
                            .bg(rgb(SURFACE))
                            .hover(|s| s.bg(rgb(0xffec9b)))
                            .child(glyph(Icon::Download, 17., "#484c55")),
                    )
            },
        ))
}
