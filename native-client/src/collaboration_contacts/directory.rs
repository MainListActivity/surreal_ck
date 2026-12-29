use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{Presentation, model::Intent, parts::*};

pub fn directory(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let resolve = ui.resolve_asset;
    let query = ui.intent_dispatch();
    let select = ui.intent_dispatch();
    let retry = ui.intent_dispatch();
    let retry_old = ui.intent_dispatch();
    scroll().flex_1().child(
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
                                text("通讯录")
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
                            .child(
                                input()
                                    .value(move || data.get().query)
                                    .on_change(move |value: &str| {
                                        query(Intent::Search(value.to_owned()))
                                    })
                                    .placeholder("搜索团队成员")
                                    .flex_1()
                                    .text_size(px(14.)),
                            ),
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
                                    text("显示上次读取的通讯录 · 可能不是最新")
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
                    .child(each(
                        move || data.get().visible(),
                        |member| member.id.clone(),
                        move |member, _| {
                            let send = select.clone();
                            button()
                                .on_press(move || {
                                    send(Intent::OpenProfile(member.get_untracked().id))
                                })
                                .flex_row()
                                .items_center()
                                .w_full()
                                .h(px(62.))
                                .p(px(10.))
                                .gap_3()
                                .rounded(px(9.))
                                .hover(|s| s.bg(rgb(SURFACE)))
                                .child(avatar(
                                    move || {
                                        let person = member.get();
                                        (person.name, person.picture)
                                    },
                                    resolve,
                                    42.,
                                    13.44,
                                ))
                                .child(
                                    view()
                                        .flex_1()
                                        .min_w(px(0.))
                                        .child(
                                            text(move || member.get().name)
                                                .text_size(px(15.))
                                                .line_height(px(22.))
                                                .truncate(),
                                        )
                                        .child(
                                            text(move || {
                                                member
                                                    .get()
                                                    .job
                                                    .unwrap_or_else(|| "职务未提供".into())
                                            })
                                            .text_color(rgb(0x888c96))
                                            .text_size(px(13.))
                                            .line_height(px(20.))
                                            .truncate(),
                                        ),
                                )
                                .child(glyph(Icon::Chevron, 17., "#202127"))
                        },
                    )),
            ),
    )
}
