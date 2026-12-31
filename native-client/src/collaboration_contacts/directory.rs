use nsh_base::{button, input};
use nsh_core::prelude::*;

use super::{Presentation, model::Intent, parts::*};

pub fn directory(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let resolve = ui.resolve_asset;
    let empty_icon = ui.empty_icon;
    let live = data.get_untracked().scope.provenance == super::model::Provenance::Live;
    let query = ui.intent_dispatch();
    let select = ui.intent_dispatch();
    let retry = ui.intent_dispatch();
    let retry_old = ui.intent_dispatch();
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    let hover_diagnostic = use_context::<super::D06HoverDiagnostic>().is_some();
    scroll()
        .keyboard_taps(KeyboardTaps::Handled)
        .flex_1()
        .child(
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
                                .style_when(live, |s| s.flex_row().items_center().justify_between())
                                .mb(px(24.))
                                .translate_y(px(-2.))
                                .child(
                                    text("通讯录")
                                        .text_size(px(24.))
                                        .line_height(px(36.))
                                        .font_weight(FontWeight::BOLD),
                                )
                                .child(when(
                                    move || data.get().workspace_label.is_some(),
                                    move || {
                                        text(move || data.get().workspace_label.unwrap_or_default())
                                            .max_w(|| px((window().width.0 * 0.48).min(330.)))
                                            .text_size(px(12.))
                                            .text_color(rgb(MUTED))
                                            .truncate()
                                    },
                                )),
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
                                        .placeholder(if live {
                                            "按姓名或邮箱搜索"
                                        } else {
                                            "搜索团队成员"
                                        })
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
                                                .style_when(live, |s| {
                                                    s.min_h(px(44.)).justify_center()
                                                })
                                                .rounded(px(8.))
                                                .bg(rgb(TINT))
                                                .child(
                                                    text(move || {
                                                        if data.get().scope.provenance
                                                            == super::model::Provenance::Live
                                                        {
                                                            "选择工作区后重试"
                                                        } else {
                                                            "重试"
                                                        }
                                                    })
                                                    .text_size(px(13.)),
                                                )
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
                                    .child(when(
                                        move || {
                                            let state = data.get();
                                            empty_icon.is_some()
                                                && state.phase == super::model::ReadPhase::Ready
                                                && state.query.trim().is_empty()
                                        },
                                        move || {
                                            let Some(icon) = empty_icon else {
                                                return view();
                                            };
                                            view()
                                                .w(px(48.))
                                                .h(px(48.))
                                                .rounded(px(14.))
                                                .bg(rgb(SURFACE))
                                                .items_center()
                                                .justify_center()
                                                .child(image(icon()).w(px(24.)).h(px(24.)))
                                        },
                                    ))
                                    .child(
                                        text(move || data.get().empty_label().to_owned())
                                            .text_size(px(14.))
                                            .text_color(rgb(MUTED)),
                                    )
                                    .child(when(
                                        move || data.get().empty_detail.is_some(),
                                        move || {
                                            text(move || {
                                                data.get().empty_detail.unwrap_or_default()
                                            })
                                            .text_size(px(13.))
                                            .text_color(rgb(MUTED))
                                        },
                                    ))
                                    .child(when(
                                        move || {
                                            data.get().can_retry() && !data.get().has_old_data()
                                        },
                                        move || {
                                            let send = send.clone();
                                            button()
                                                .on_press(move || send(Intent::ReadAgain))
                                                .px_3()
                                                .py_1()
                                                .style_when(live, |s| {
                                                    s.min_h(px(44.)).justify_center()
                                                })
                                                .rounded(px(8.))
                                                .bg(rgb(TINT))
                                                .child(
                                                    text(move || {
                                                        if data.get().scope.provenance
                                                            == super::model::Provenance::Live
                                                        {
                                                            "选择工作区后重试"
                                                        } else {
                                                            "重试"
                                                        }
                                                    })
                                                    .text_size(px(13.)),
                                                )
                                        },
                                    ))
                            },
                        ))
                        .child(each(
                            move || data.get().visible(),
                            |member| member.id.clone(),
                            move |member, _| {
                                let send = select.clone();
                                let row = button()
                                    .on_press(move || {
                                        send(Intent::OpenProfile(member.get_untracked().id))
                                    })
                                    .disabled(move || {
                                        data.get().phase != super::model::ReadPhase::Ready
                                    })
                                    .accessibility_label(move || {
                                        let contact = member.get();
                                        Some(SharedString::from(
                                            contact.email.as_ref().map_or_else(
                                                || contact.name.clone(),
                                                |email| format!("{} · {}", contact.name, email),
                                            ),
                                        ))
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
                                                text(move || {
                                                    let contact = member.get();
                                                    if contact.pending {
                                                        format!("{} · 待加入", contact.name)
                                                    } else {
                                                        contact.name
                                                    }
                                                })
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
                                    .child(glyph(Icon::Chevron, 17., "#202127"));
                                #[cfg(all(
                                    debug_assertions,
                                    target_os = "linux",
                                    feature = "desktop"
                                ))]
                                if hover_diagnostic && member.get_untracked().pending {
                                    // The Button itself stays unmodified. This
                                    // equal-size BoxNone envelope observes real
                                    // pointer crossing only in the explicit
                                    // synthetic experiment and never owns presses.
                                    return view()
                                        .w_full()
                                        .h(px(62.))
                                        .pointer_events(PointerEvents::BoxNone)
                                        .on_mouse_enter(move |event: &MouseEvent| {
                                            eprintln!(
                                                "d06-hover:event=enter pending=true root={},{}",
                                                event.page_position.x.0, event.page_position.y.0
                                            );
                                        })
                                        .on_mouse_leave(move |event: &MouseEvent| {
                                            eprintln!(
                                                "d06-hover:event=leave pending=true root={},{}",
                                                event.page_position.x.0, event.page_position.y.0
                                            );
                                        })
                                        .child(row)
                                        .into_element();
                                }
                                row.into_element()
                            },
                        )),
                ),
        )
}
