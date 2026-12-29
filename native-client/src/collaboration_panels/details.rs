use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, PanelKind},
    parts::*,
};

fn pref_row(ui: &Presentation, pinned: bool) -> impl IntoElement {
    let data = ui.data;
    let dispatch = ui.intent_dispatch();
    let value = move || {
        if pinned {
            data.get().pinned
        } else {
            data.get().muted
        }
    };
    button()
        .accessibility_label(if pinned {
            "置顶会话"
        } else {
            "消息免打扰"
        })
        .on_press(move || {
            if data.get_untracked().preferences_editable()
                && let Some(current) = value()
            {
                dispatch(if pinned {
                    Intent::SetPinned(!current)
                } else {
                    Intent::SetMuted(!current)
                });
            }
        })
        .disabled(move || !data.get().preferences_editable() || value().is_none())
        .flex_row()
        .items_center()
        .gap_3()
        .w_full()
        .h(px(42.))
        .p(px(10.))
        .rounded(px(9.))
        .hover(|s| s.bg(rgb(SURFACE)))
        .child(glyph(
            if pinned { Icon::Pin } else { Icon::Mute },
            18.,
            "#202127",
        ))
        .child(
            text(if pinned {
                "置顶会话"
            } else {
                "消息免打扰"
            })
            .text_size(px(15.)),
        )
        .child(view().flex_1())
        .child(
            when(move || value().is_some(), move || switch(value))
                .otherwise(|| text("未确认").text_color(rgb(MUTED)).text_size(px(12.))),
        )
}

pub fn details(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let resolver = ui.resolve_asset;
    let open = ui.intent_dispatch();
    let member = ui.intent_dispatch();
    view()
        .gap(px(6.))
        .child(pref_row(&ui, true))
        .child(pref_row(&ui, false))
        .child(
            button()
                .on_press(move || open(Intent::Open(PanelKind::Files)))
                .flex_row()
                .items_center()
                .w_full()
                .h(px(42.))
                .p(px(10.))
                .gap_3()
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(glyph(Icon::Folder, 18., "#202127"))
                .child(text("会话文件").text_size(px(15.)))
                .child(view().flex_1())
                .child(glyph(Icon::Chevron, 17., "#202127")),
        )
        .child(
            view()
                .h(px(20.))
                .mt(px(22.))
                .mb(px(12.))
                .justify_center()
                .child(
                    text(move || {
                        let state = data.get();
                        if state.details.readable() {
                            state
                                .member_count
                                .map(|n| format!("成员 · {n}"))
                                .unwrap_or_else(|| "成员 · 数量未确认".into())
                        } else {
                            "成员 · 未确认".into()
                        }
                    })
                    .text_color(rgb(0x7c818b))
                    .text_size(px(14.)),
                ),
        )
        .child(each(
            move || data.get().display_members(),
            |entry| entry.person.id.clone(),
            move |entry, _| {
                let send = member.clone();
                button()
                    .on_press(move || send(Intent::OpenMember(entry.get_untracked().person.id)))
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
                            let person = entry.get().person;
                            (person.name, person.picture)
                        },
                        resolver,
                    ))
                    .child(
                        view()
                            .flex_1()
                            .min_w(px(0.))
                            .child(
                                text(move || entry.get().person.name)
                                    .text_size(px(15.))
                                    .line_height(px(22.))
                                    .truncate(),
                            )
                            .child(
                                text(move || {
                                    entry.get().job.unwrap_or_else(|| "职务未提供".into())
                                })
                                .text_color(rgb(0x888c96))
                                .text_size(px(13.))
                                .line_height(px(20.))
                                .truncate(),
                            ),
                    )
                    .child(glyph(Icon::Chevron, 17., "#202127"))
            },
        ))
}
