//! Formal composer menus. Faces are local text; the other menus expose only
//! the capabilities actually available in this native direct conversation.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

mod parts;
use parts::check;

const INK: u32 = 0x202127;
const MUTED: u32 = 0x70737c;
const SURFACE: u32 = 0xf5f6f8;

pub const FACES: [&str; 6] = [
    "(＾▽＾)",
    "( •̀ᴗ•́ )و",
    "( ˘͈ ᵕ ˘͈ )",
    "(=^･ω･^=)",
    "(￣▽￣)ノ",
    "(⊙_⊙)",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Menu {
    Faces,
    Mention,
    SendMode,
}

#[derive(Clone)]
pub struct Hooks {
    pub toolbar: ElementRef,
    pub menu: Signal<Option<Menu>>,
    pub can_insert: Rc<dyn Fn(usize) -> bool>,
    pub insert: Rc<dyn Fn(usize)>,
    pub close: Rc<dyn Fn()>,
}

pub fn screen(hooks: Hooks) -> impl IntoElement {
    let menu = hooks.menu;
    each(
        move || menu.get().into_iter().collect::<Vec<_>>(),
        |menu| *menu,
        move |menu, _| popup(menu.get_untracked(), hooks.clone()),
    )
}

fn popup(menu: Menu, hooks: Hooks) -> impl IntoElement {
    let close = hooks.close.clone();
    let cancel = hooks.close.clone();
    let escape = hooks.close.clone();
    on_key_with(
        "escape",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| escape(),
    );
    let reserve = move || {
        let available = (window().height.0 - keyboard_height().0 - 22.).max(100.);
        let natural: f32 = match menu {
            Menu::Faces => 262.,
            Menu::Mention => 108.,
            Menu::SendMode => 122.,
        };
        px(natural.min(available * 0.5))
    };
    // The core's desktop onPressOutside fires at touch start without
    // consuming release. A normal popover therefore passes that same click
    // through to controls such as retry. Use the NSH transparent-backdrop
    // pattern on every platform for these input menus. It is made before
    // the anchored popup, so the latter receives its own actual presses;
    // outside presses are taken until release, then only close the menu.
    let backdrop = overlay()
        .inset_0()
        .focusable(false)
        .pointer_events(PointerEvents::Auto)
        .on_press(move || close());
    let popup = overlay()
        .anchor(&hooks.toolbar)
        .placement(Placement::Top)
        .align(if menu == Menu::SendMode {
            Align::End
        } else {
            Align::Start
        })
        .offset(|| {
            px(if window().width.0 <= 820. {
                10.
            } else if window().width.0 <= 1140. || window().height.0 <= 872. {
                9.
            } else {
                8.
            })
        })
        .margin(px(8.))
        .on_cancel(move || cancel())
        .child(
            view()
                .w(px(210.))
                .h(reserve)
                .p(px(8.))
                .rounded(px(18.))
                .bg(rgb(0xffffff))
                .text_color(rgb(INK))
                .translate_x(move || {
                    px(if menu == Menu::SendMode {
                        if window().width.0 <= 820. { 2. } else { 5. }
                    } else if window().width.0 <= 820. {
                        5.
                    } else {
                        0.
                    })
                })
                .shadow([BoxShadow {
                    offset_x: px(0.),
                    offset_y: px(8.),
                    blur: px(if menu == Menu::SendMode { 30. } else { 48. }),
                    spread: px(0.),
                    color: rgba(0x19192126).into(),
                    inset: false,
                }])
                .child(match menu {
                    Menu::Faces => faces(hooks).into_element(),
                    Menu::Mention => mention().into_element(),
                    Menu::SendMode => send_mode().into_element(),
                }),
        );
    view().child(backdrop).child(popup)
}

fn faces(hooks: Hooks) -> impl IntoElement {
    let mut list = view();
    for (index, face) in FACES.into_iter().enumerate() {
        let insert = hooks.insert.clone();
        let enabled = hooks.can_insert.clone();
        list = list.child(
            button()
                .accessibility_label(face)
                .on_press(move || insert(index))
                .disabled(move || !enabled(index))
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
    scroll()
        .flex_1()
        .keyboard_taps(KeyboardTaps::Handled)
        .scrollbar(false)
        .child(list)
}

fn mention() -> impl IntoElement {
    scroll().flex_1().child(
        view()
            .p(px(10.))
            .gap(px(8.))
            .child(
                text(crate::lang::known_label("提及成员暂未开通"))
                    .text_size(px(14.))
                    .font_weight(FontWeight::SEMIBOLD),
            )
            .child(
                text(crate::lang::known_label("当前私聊不支持成员引用或提醒。"))
                    .w_full()
                    .text_size(px(13.))
                    .line_height(px(19.5))
                    .text_color(rgb(MUTED)),
            ),
    )
}

fn send_mode() -> impl IntoElement {
    scroll().flex_1().child(
        view()
            .child(
                view()
                    .h(px(41.))
                    .px(px(10.))
                    .gap(px(6.))
                    .flex_row()
                    .items_center()
                    .child(
                        text(crate::lang::known_label("Enter 发送"))
                            .text_size(px(14.))
                            .line_height(px(21.)),
                    )
                    .child(check()),
            )
            .child(
                view().h(px(41.)).px(px(10.)).justify_center().child(
                    text(crate::lang::known_label("Shift + Enter 换行"))
                        .text_size(px(14.))
                        .line_height(px(21.)),
                ),
            )
            .child(
                text(crate::lang::known_label("当前固定方式，暂不可切换"))
                    .px(px(10.))
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(MUTED)),
            ),
    )
}
