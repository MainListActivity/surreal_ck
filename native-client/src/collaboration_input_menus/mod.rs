//! Independent anchored composer menus. No data access, notifications or transport.
use crate::collaboration_message::model::{Provenance, ScreenScope};
use nsh_base::button;
use nsh_core::prelude::*;
use std::rc::Rc;
pub mod model;
mod parts;
use model::{FACES, Intent, Menu, MenuData, ScopedIntent};
use parts::*;

#[derive(Clone)]
pub struct Presentation {
    data: Signal<Option<MenuData>>,
    scope: ScreenScope,
    conversation_id: String,
    toolbar: ElementRef,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    resolve: AssetResolver,
}
impl Presentation {
    pub fn new(
        data: Signal<Option<MenuData>>,
        scope: ScreenScope,
        conversation_id: String,
        toolbar: ElementRef,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve: AssetResolver,
    ) -> Self {
        Self {
            data,
            scope,
            conversation_id,
            toolbar,
            dispatch,
            resolve,
        }
    }
    fn send(&self) -> Rc<dyn Fn(Intent)> {
        let scope = self.scope.clone();
        let id = self.conversation_id.clone();
        let dispatch = self.dispatch.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                conversation_id: id.clone(),
                action,
            })
        })
    }
}
fn current(ui: &Presentation) -> Option<MenuData> {
    ui.data
        .get()
        .filter(|d| d.valid_for(&ui.scope, &ui.conversation_id))
}
pub fn screen(ui: Presentation) -> impl IntoElement {
    let test = ui.clone();
    when(move || current(&test).is_some(), move || popup(ui.clone()))
}

fn popup(ui: Presentation) -> impl IntoElement {
    let menu_test = ui.clone();
    let alignment = ui.clone();
    let right = ui.clone();
    let height = ui.clone();
    let bottom = ui.clone();
    let short_popup = ui.clone();
    let face_ui = ui.clone();
    let mention_ui = ui.clone();
    let mode_ui = ui.clone();
    let close = ui.send();
    let escape = ui.send();
    let reserve = if ui.scope.provenance == Provenance::Example {
        22.
    } else {
        0.
    };
    let popup_height = move |d: &MenuData| {
        let natural = match d.menu {
            Menu::Faces => 262.,
            Menu::Mention => 16. + 44. * d.members.len() as f32,
            Menu::SendMode => 98.,
        };
        natural.min((window().height.0 - reserve) * 0.4)
    };
    overlay()
        .anchor(&ui.toolbar)
        .placement(Placement::Top)
        .align(move || {
            if current(&alignment).is_some_and(|d| d.menu == Menu::SendMode) {
                Align::End
            } else {
                Align::Start
            }
        })
        .offset(move || {
            px(if window().width.0 <= 820. {
                10.
            } else if window().width.0 <= 1140. || window().height.0 - reserve <= 850. {
                9.
            } else {
                8.
            })
        })
        .margin(px(8.))
        .on_press_outside(move |_: &Point<Points>| close(Intent::Close))
        .on_cancel(move || escape(Intent::Close))
        .child(
            view()
                .w(px(210.))
                .h(move || px(current(&height).map_or(0., |d| popup_height(&d))))
                .px(px(8.))
                .pt(px(8.))
                .pb(move || {
                    px(
                        if current(&bottom).is_some_and(|d| {
                            d.menu == Menu::Mention
                                && (16. + 44. * d.members.len() as f32) > popup_height(&d)
                        }) {
                            0.
                        } else {
                            8.
                        },
                    )
                })
                .translate_x(move || {
                    px(
                        if current(&right).is_some_and(|d| d.menu == Menu::SendMode) {
                            if window().width.0 <= 820. { 2. } else { 5. }
                        } else if window().width.0 <= 820. {
                            5.
                        } else {
                            0.
                        },
                    )
                })
                .rounded(px(18.))
                .bg(rgb(0xffffff))
                .text_color(rgb(INK))
                .shadow([BoxShadow {
                    offset_x: px(0.),
                    offset_y: px(8.),
                    blur: px(48.),
                    spread: px(0.),
                    color: rgba(0x19192126).into(),
                    inset: false,
                }])
                .style_when(
                    move || current(&short_popup).is_some_and(|d| d.menu == Menu::SendMode),
                    |style| {
                        style.shadow([BoxShadow {
                            offset_x: px(0.),
                            offset_y: px(8.),
                            blur: px(30.),
                            spread: px(0.),
                            color: rgba(0x19192126).into(),
                            inset: false,
                        }])
                    },
                )
                .child(when(
                    move || current(&menu_test).is_some_and(|d| d.menu == Menu::Faces),
                    move || faces(face_ui.clone()),
                ))
                .child(when(
                    {
                        let u = mention_ui.clone();
                        move || current(&u).is_some_and(|d| d.menu == Menu::Mention)
                    },
                    move || mentions(mention_ui.clone()),
                ))
                .child(when(
                    {
                        let u = mode_ui.clone();
                        move || current(&u).is_some_and(|d| d.menu == Menu::SendMode)
                    },
                    move || send_mode(mode_ui.clone()),
                )),
        )
}

fn faces(ui: Presentation) -> impl IntoElement {
    let mut list = view().flex_1();
    for (index, face) in FACES.into_iter().enumerate() {
        let send = ui.send();
        let check = ui.clone();
        list = list.child(
            button()
                .accessibility_label(face)
                .on_press(move || send(Intent::InsertFace(index)))
                .disabled(move || !current(&check).is_some_and(|d| d.can_insert))
                .h(px(41.))
                .w_full()
                .px(px(10.))
                .flex_none()
                .flex_row()
                .items_center()
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(text(face).text_size(px(14.)).line_height(px(21.))),
        );
    }
    list
}
fn mentions(ui: Presentation) -> impl IntoElement {
    let data = ui.clone();
    let send = ui.clone();
    let resolve = ui.resolve;
    scroll().flex_1().scrollbar(false).child(view().child(each(
        move || current(&data).map_or_else(Vec::new, |d| d.members),
        |p| p.id.clone(),
        move |person, _| {
            let p = person.get_untracked();
            let id = p.id.clone();
            let check = send.clone();
            let action = send.send();
            button()
                .accessibility_label(p.name.clone())
                .on_press(move || action(Intent::InsertMention(id.clone())))
                .disabled(move || !current(&check).is_some_and(|d| d.can_insert))
                .h(px(44.))
                .w_full()
                .flex_none()
                .px(px(10.))
                .gap(px(12.))
                .flex_row()
                .items_center()
                .rounded(px(9.))
                .hover(|s| s.bg(rgb(SURFACE)))
                .child(avatar(p.name.clone(), p.picture, resolve))
                .child(text(p.name).text_size(px(14.)).line_height(px(21.)))
        },
    )))
}

fn send_mode(ui: Presentation) -> impl IntoElement {
    let mut rows = view().flex_1();
    for (enter, label) in [(true, "Enter 发送"), (false, "Ctrl / ⌘ + Enter 发送")] {
        let active = ui.clone();
        let enabled = ui.clone();
        let send = ui.send();
        rows = rows.child(
            button()
                .accessibility_label(label)
                .on_press(move || send(Intent::ChooseSendMode(enter)))
                .disabled(move || !current(&enabled).is_some_and(|d| d.send_on_enter.is_some()))
                .w_full()
                .h(px(41.))
                .px(px(10.))
                .gap(px(6.))
                .flex_none()
                .flex_row()
                .items_center()
                .hover(|s| s.bg(rgb(SURFACE)))
                .rounded(px(9.))
                .child(text(label).text_size(px(14.)).line_height(px(21.)))
                .child(when(
                    move || current(&active).is_some_and(|d| d.send_on_enter == Some(enter)),
                    check,
                )),
        );
    }
    rows
}
