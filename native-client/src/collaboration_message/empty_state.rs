use nsh_base::button;
use nsh_core::prelude::*;

use super::{
    Presentation,
    model::{Intent, ReadTarget},
    parts::*,
};

pub fn message(
    label: impl Fn() -> String + 'static,
    retry: impl Fn() -> bool + 'static,
    target: ReadTarget,
    ui: Presentation,
) -> impl IntoElement {
    let dispatch = ui.intent_dispatch();
    view()
        .flex_1()
        .items_center()
        .justify_center()
        .gap_3()
        .p_5()
        .child(glyph(Icon::Chat, 32.))
        .child(text(label).text_size(px(14.)).text_color(rgb(MUTED)))
        .child(when(retry, move || {
            let dispatch = dispatch.clone();
            let target = target.clone();
            button()
                .on_press(move || dispatch(Intent::RetryRead(target.clone())))
                .px_4()
                .py_2()
                .rounded(px(10.))
                .bg(rgb(GOLD))
                .child(text(crate::lang::known_label("重试")).text_color(rgb(INK)))
        }))
}
