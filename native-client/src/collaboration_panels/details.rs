use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, PanelKind},
    parts::*,
};

pub fn details(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let resolver = ui.resolve_asset;
    let open = ui.intent_dispatch();
    let member = ui.intent_dispatch();
    let settings = ui.intent_dispatch();
    let pin = ui.intent_dispatch();
    let mute = ui.intent_dispatch();
    view()
        .gap(px(6.))
        .child(when(
            move || data.get().can_open_files,
            move || {
                let open = open.clone();
                // Time visual probe control.
                let control = button();
                #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
                let control = if crate::local_time::visual_measure_enabled("会话文件") {
                    let reference = element_ref();
                    crate::local_time::visual_measure("会话文件", reference);
                    control.element_ref(&reference)
                } else {
                    control
                };
                // End time visual probe control.
                let control = crate::low_window_probe!("会话文件", control);
                control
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
                    .child(text(crate::lang::known_label("会话文件")).text_size(px(15.)))
                    .child(view().flex_1())
                    .child(glyph(Icon::Chevron, 17., "#202127"))
            },
        ))
        .child(when(
            move || data.get().can_open_connection_settings,
            move || {
                let send = settings.clone();
                button()
                    .on_press(move || send(Intent::OpenConnectionSettings))
                    .accessibility_label(crate::lang::known_a11y("连接设置"))
                    .flex_row()
                    .items_center()
                    .w_full()
                    .h(px(44.))
                    .px_3()
                    .rounded(px(9.))
                    .bg(rgb(SURFACE))
                    .child(text(crate::lang::known_label("连接设置")).text_size(px(15.)))
            },
        ))
        .child(when(
            move || data.get().pinned.is_some(),
            move || {
                let send = pin.clone();
                preference(
                    "置顶",
                    move || data.get().pinned,
                    move || data.get().activity_writable,
                    move |value| send(Intent::Pin(value)),
                )
            },
        ))
        .child(when(
            move || data.get().muted.is_some(),
            move || {
                let send = mute.clone();
                preference(
                    "免打扰",
                    move || data.get().muted,
                    move || data.get().activity_writable,
                    move |value| send(Intent::Mute(value)),
                )
            },
        ))
        .child(when(
            move || {
                data.get().scope.provenance == crate::collaboration_message::model::Provenance::Live
                    && (data.get().pinned.is_none() || data.get().muted.is_none())
            },
            || {
                text(crate::lang::known_label("本机会话偏好尚未确认。"))
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
            },
        ))
        .child(when(
            move || data.get().connection_note.is_some(),
            move || {
                text(move || data.get().connection_note.unwrap_or_default())
                    .text_size(px(13.))
                    .text_color(rgb(MUTED))
            },
        ))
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
                                .map(|n| {
                                    if crate::lang::english() {
                                        format!("Members · {n}")
                                    } else {
                                        format!("成员 · {n}")
                                    }
                                })
                                .unwrap_or_else(|| crate::lang::known("成员 · 数量未确认").into())
                        } else {
                            crate::lang::known("成员 · 未确认").into()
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
                    .on_press(move || {
                        if data.get_untracked().can_open_member {
                            send(Intent::OpenMember(entry.get_untracked().person.id));
                        }
                    })
                    .disabled(move || !data.get().can_open_member)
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
                                    entry
                                        .get()
                                        .job
                                        .unwrap_or_else(|| crate::lang::known("职务未提供").into())
                                })
                                .text_color(rgb(0x888c96))
                                .text_size(px(13.))
                                .line_height(px(20.))
                                .truncate(),
                            ),
                    )
                    .child(when(
                        move || data.get().can_open_member,
                        || glyph(Icon::Chevron, 17., "#202127"),
                    ))
            },
        ))
}

fn preference(
    label: &'static str,
    current: impl Fn() -> Option<bool> + Copy + 'static,
    writable: impl Fn() -> bool + Copy + 'static,
    change: impl Fn(bool) + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(crate::lang::known_a11y(label))
        .on_press(move || {
            if writable()
                && let Some(value) = current()
            {
                change(!value);
            }
        })
        .disabled(move || current().is_none() || !writable())
        .disabled_style(|s| s.opacity(0.65))
        .w_full()
        .h(px(44.))
        .px_3()
        .flex_row()
        .items_center()
        .justify_between()
        .rounded(px(9.))
        .hover(|s| s.bg(rgb(SURFACE)))
        .child(text(crate::lang::known_label(label)).text_size(px(15.)))
        .child(
            view()
                .flex_row()
                .items_center()
                .gap_2()
                .child(
                    text(move || {
                        if current() == Some(true) {
                            crate::lang::known("开启")
                        } else {
                            crate::lang::known("关闭")
                        }
                    })
                    .text_size(px(12.))
                    .text_color(rgb(MUTED)),
                )
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .w(px(36.))
                        .h(px(22.))
                        .px(px(2.))
                        .rounded_full()
                        .style_when(move || current() == Some(true), |s| s.justify_end())
                        .bg(move || {
                            rgb(if current() == Some(true) {
                                GOLD
                            } else {
                                0xd5d7db
                            })
                        })
                        .child(
                            view()
                                .w(px(18.))
                                .h(px(18.))
                                .rounded_full()
                                .bg(rgb(0xffffff)),
                        ),
                ),
        )
}
