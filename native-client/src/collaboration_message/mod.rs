//! Native message-screen presentation. No business service, credentials or storage.
use std::rc::Rc;

use nsh_base::button;
use nsh_core::prelude::*;

// The actual module lives with the shared composer presentation so even the
// independent #[path] examples compile the same optional hook boundary.
#[path = "../collaboration_input_menus/mod.rs"]
pub mod input_menus;
pub mod model;

mod chat_header;
mod composer;
mod empty_state;
mod first_chat;
mod message_bubble;
mod parts;
mod session_list;

use model::{Intent, Provenance, ScopedIntent, ScreenData, ScreenScope, Tool};
pub use parts::landscape_desktop;
use parts::*;

// Optional host-owned entry; old direct and legacy-group fixtures keep the
// previous layout exactly when no new group entry is supplied.
#[derive(Clone)]
pub struct GroupEntry {
    pub label: Rc<dyn Fn() -> String>,
    pub enabled: Rc<dyn Fn() -> bool>,
    pub open: Rc<dyn Fn()>,
}
/// Maps an opaque, already-authorized presentation reference to a local source.
/// The preview resolver only knows its bundled synthetic assets.
pub type AssetResolver = fn(&str) -> Option<String>;

#[derive(Clone)]
pub struct Presentation {
    pub data: Signal<ScreenData>,
    dispatch: Rc<dyn Fn(ScopedIntent)>,
    pub resolve_asset: AssetResolver,
    history_cap: Option<fn() -> Points>,
    history_ref: Option<ElementRef>,
    read_visible: Option<Rc<dyn Fn() -> bool>>,
    input_menu_hooks: Option<input_menus::Hooks>,
    group_entry: Option<GroupEntry>,
    scope: ScreenScope,
}

impl Presentation {
    pub fn new(
        data: Signal<ScreenData>,
        dispatch: Rc<dyn Fn(ScopedIntent)>,
        resolve_asset: AssetResolver,
    ) -> Self {
        let scope = data.get_untracked().scope;
        Self {
            data,
            dispatch,
            resolve_asset,
            history_cap: None,
            history_ref: None,
            read_visible: None,
            input_menu_hooks: None,
            group_entry: None,
            scope,
        }
    }

    pub fn with_group_entry(mut self, entry: Option<GroupEntry>) -> Self {
        self.group_entry = entry;
        self
    }
    /// Retain the formal host's existing narrow-keyboard history reservation.
    /// Independent design examples do not have a host cap.
    pub fn with_history_cap(mut self, cap: fn() -> Points) -> Self {
        self.history_cap = Some(cap);
        self
    }

    /// Optional handle for the current virtualized live history, used only
    /// after the host verifies a search hit belongs to this exact mount.
    pub fn with_history_ref(mut self, history_ref: ElementRef) -> Self {
        self.history_ref = Some(history_ref);
        self
    }

    /// The host owns overlays, foreground state and the active session.
    pub fn with_read_visibility(mut self, visible: impl Fn() -> bool + 'static) -> Self {
        self.read_visible = Some(Rc::new(visible));
        self
    }

    /// Optional real-host toolbar anchor and scoped local input-menu callbacks.
    pub fn with_input_menu_hooks(mut self, hooks: input_menus::Hooks) -> Self {
        self.input_menu_hooks = Some(hooks);
        self
    }

    /// Bind every UI intent to the mount that created it. The host must reject
    /// a stale scope/generation before handling either reads or writes.
    pub fn intent_dispatch(&self) -> Rc<dyn Fn(Intent)> {
        let dispatch = self.dispatch.clone();
        let scope = self.scope.clone();
        Rc::new(move |action| {
            dispatch(ScopedIntent {
                scope: scope.clone(),
                action,
            })
        })
    }
}

fn rail(ui: Presentation, vertical: bool, include_profile: bool) -> impl IntoElement {
    let data = ui.data;
    let short = move || {
        vertical && data.get().scope.provenance == Provenance::Live && content_height(data) <= 850.
    };
    let tiny =
        move || vertical && data.get().scope.provenance == Provenance::Live && tiny_desktop();
    let mut bar = crate::low_window_probe!("rail-content", view())
        .items_center()
        .gap(move || px(if short() { 6. } else { 13. }))
        .pt(move || px(if short() { 8. } else { 18. }))
        .pb(move || px(if short() { 8. } else { 24. }))
        .w(move || {
            px(if tiny() {
                48.
            } else if compact(data) {
                72.
            } else {
                84.
            })
        })
        .style_when(tiny, |style| style.gap(px(3.)).pt(px(3.)).pb(px(3.)))
        .style_when(
            move || !vertical,
            |s| s.flex_row().w_full().justify_around().p(px(6.)).gap(px(0.)),
        )
        .bg(rgb(SURFACE))
        .child(when(
            move || vertical,
            move || {
                view().mb(move || px(if short() { 6. } else { 19. })).child(
                    when(tiny, || brand(20.))
                        .otherwise(move || when(short, || brand(32.)).otherwise(|| brand(46.))),
                )
            },
        ));
    for (name, symbol, tool) in [
        ("消息", Icon::Chat, None),
        ("会议", Icon::Video, Some(Tool::Meetings)),
        ("通讯录", Icon::Users, Some(Tool::Contacts)),
        ("文件", Icon::Folder, Some(Tool::Files)),
    ] {
        let dispatch = ui.intent_dispatch();
        bar = bar.child(
            crate::low_window_probe!(name, button())
                .on_press(move || {
                    if let Some(tool) = tool {
                        dispatch(Intent::OpenTool(tool));
                    } else {
                        dispatch(Intent::BackToList);
                    }
                })
                .accessibility_label(crate::lang::known_a11y(name))
                .w(move || {
                    px(if tiny() {
                        40.
                    } else {
                        crate::lang::navigation_button_width()
                    })
                })
                .h(move || {
                    px(if tiny() {
                        32.
                    } else if short() {
                        48.
                    } else {
                        61.
                    })
                })
                .style_when(tiny, |style| style.gap(px(0.)))
                .flex_shrink_0()
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .bg(if tool.is_none() {
                    rgb(GOLD)
                } else {
                    rgb(SURFACE)
                })
                .hover(|s| s.opacity(0.9))
                .child(
                    view()
                        .w(move || px(if tiny() { 16. } else { 24. }))
                        .h(move || px(if tiny() { 16. } else { 24. }))
                        .style_when(move || !vertical, |s| s.translate_y(px(-3.)))
                        .child(
                            when(tiny, move || {
                                glyph_tint(
                                    symbol,
                                    16.,
                                    if tool.is_none() { "#202127" } else { "#60636e" },
                                )
                            })
                            .otherwise(move || {
                                glyph_tint(
                                    symbol,
                                    24.,
                                    if tool.is_none() { "#202127" } else { "#60636e" },
                                )
                            }),
                        ),
                )
                .child(
                    crate::locale_label_probe!(name, text(crate::lang::known_label(name)))
                        .text_size(move || px(if tiny() { 10. } else { 12. }))
                        .text_color(if tool.is_none() {
                            rgb(0x202127)
                        } else {
                            rgb(0x60636e)
                        })
                        .style_when(tool.is_none(), |s| s.font_weight(FontWeight::SEMIBOLD)),
                )
                .child(when(
                    move || tool.is_none() && data.get().badge_total().is_some_and(|n| n > 0),
                    move || {
                        view()
                            .absolute()
                            .top(px(-4.))
                            .right(px(-3.))
                            .rounded_full()
                            .border_2()
                            .border_color(rgb(SURFACE))
                            .child(badge(move || {
                                data.get()
                                    .badge_total()
                                    .map(|n| n.to_string())
                                    .unwrap_or_default()
                            }))
                    },
                )),
        );
    }
    let settings = ui.intent_dispatch();
    bar.child(when(move || vertical && !short(), || view().flex_1()))
        .child(
            crate::low_window_probe!("设置", button())
                .accessibility_label(crate::lang::known_a11y("设置"))
                .on_press(move || settings(Intent::OpenTool(Tool::Settings)))
                .w(move || px(if tiny() { 40. } else { 44. }))
                .h(move || px(if tiny() { 32. } else { 44. }))
                .flex_shrink_0()
                .mb(px(4.))
                .rounded(px(12.))
                .items_center()
                .justify_center()
                .child(glyph(Icon::Settings, 24.)),
        )
        .child(when(
            move || vertical && include_profile,
            move || rail_profile(ui.clone(), false),
        ))
}

fn rail_profile(ui: Presentation, fixed: bool) -> impl IntoElement {
    let data = ui.data;
    let profile = ui.intent_dispatch();
    let resolver = ui.resolve_asset;
    crate::low_window_probe!("个人资料", button())
        .accessibility_label(crate::lang::known_a11y("个人资料"))
        .on_press(move || profile(Intent::OpenTool(Tool::Profile)))
        .style_when(
            move || fixed,
            |style| style.w(px(42.)).h(px(42.)).min_h(px(42.)).flex_shrink_0(),
        )
        .child(
            view()
                .child(avatar_circle(
                    move || {
                        let account = data.get().account;
                        (account.name, account.picture)
                    },
                    resolver,
                    42.,
                ))
                // A live green presence requires a real source.
                .child(when(
                    move || data.get().scope.provenance == Provenance::Example,
                    || {
                        view()
                            .absolute()
                            .right(px(-1.))
                            .bottom(px(0.))
                            .w(px(13.))
                            .h(px(13.))
                            .rounded_full()
                            .border_2()
                            .border_color(rgb(SURFACE))
                            .bg(rgb(0x33be82))
                    },
                )),
        )
}

fn desktop_navigation(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let fixed = ui.clone();
    // For an ordinary short desktop, the profile has its own bottom slot:
    // scrolling navigation cannot let the file panel slice the avatar.
    // The extremely small case retains the original whole-rail scroll.
    when(
        move || {
            data.get().scope.provenance == Provenance::Live
                && content_height(data) <= 850.
                && !tiny_desktop()
        },
        move || {
            let nav = fixed.clone();
            crate::low_window_probe!("rail-viewport", view())
                .w(px(72.))
                .min_h(px(0.))
                .flex_shrink_0()
                .bg(rgb(SURFACE))
                .child(
                    crate::low_window_probe!("rail-scroll", scroll())
                        .flex_1()
                        .min_h(px(0.))
                        .child(rail(nav, true, false)),
                )
                .child(
                    view()
                        .h(px(50.))
                        .min_h(px(50.))
                        .flex_shrink_0()
                        .items_center()
                        .justify_center()
                        .child(rail_profile(fixed.clone(), true)),
                )
                .into_element()
        },
    )
    .otherwise(move || ordinary_desktop_navigation(ui.clone()).into_element())
}

fn ordinary_desktop_navigation(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let short = ui.clone();
    when(
        move || data.get().scope.provenance == Provenance::Live && content_height(data) <= 850.,
        move || {
            crate::low_window_probe!("rail-scroll", scroll())
                .min_h(px(0.))
                .w(move || {
                    px(if tiny_desktop() {
                        48.
                    } else if compact(data) {
                        72.
                    } else {
                        84.
                    })
                })
                .flex_shrink_0()
                .bg(rgb(SURFACE))
                .child(rail(short.clone(), true, true))
        },
    )
    .otherwise(move || rail(ui.clone(), true, true))
}

fn thread(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let selected_ui = ui.clone();
    view()
        .flex_1()
        .min_h(px(0.))
        .min_w(px(0.))
        .child(each(
            move || data.get().selected_id.into_iter().collect::<Vec<_>>(),
            |id| id.clone(),
            move |id, _| {
                let conversation = id.get_untracked();
                view()
                    .flex_1()
                    .min_h(px(0.))
                    .min_w(px(0.))
                    .child(chat_header::header(&selected_ui))
                    .child(chat_header::announcement(&selected_ui))
                    .child(message_bubble::history(
                        selected_ui.clone(),
                        conversation.clone(),
                    ))
                    .child(composer::composer(&selected_ui, conversation))
            },
        ))
        .child(when(
            move || data.get().selected_id.is_none(),
            move || {
                let ui = ui.clone();
                view()
                    .flex_1()
                    .child(chat_header::header(&ui))
                    .child(empty_state::message(
                        || crate::lang::known("选择一段会话").to_owned(),
                        || false,
                        model::ReadTarget::Conversations,
                        ui.clone(),
                    ))
                    .child(when(
                        move || data.get().scope.provenance == Provenance::Live,
                        move || {
                            let send = ui.intent_dispatch();
                            button()
                                .on_press(move || send(Intent::OpenTool(Tool::NewConversation)))
                                .self_center()
                                .mb(px(24.))
                                .px_4()
                                .py_3()
                                .rounded(px(10.))
                                .bg(rgb(GOLD))
                                .child(text(crate::lang::known_label("打开连接设置")))
                        },
                    ))
            },
        ))
}

pub fn screen(ui: Presentation) -> impl IntoElement {
    let data = ui.data;
    let scope = ui.scope.clone();
    view().flex_1().min_h(px(0.)).child(
        when(
            move || data.get().scope == scope && data.get().account.id == scope.account_id,
            move || screen_inner(ui.clone()),
        )
        .otherwise(|| {
            text(crate::lang::known_label(
                "当前会话范围已失效，请重新打开消息。",
            ))
            .text_color(rgb(MUTED))
            .p_3()
        }),
    )
}

fn screen_inner(ui: Presentation) -> impl IntoElement {
    screen_shell(ui, thread)
}

/// Compose the existing shell with a presentation-only thread renderer.
/// The normal message screen retains exactly the original thread.
fn screen_shell<F, E>(ui: Presentation, render_thread: F) -> impl IntoElement
where
    F: Fn(Presentation) -> E + Clone + 'static,
    E: IntoElement + 'static,
{
    let data = ui.data;
    let desktop_rail_ui = ui.clone();
    let directory = ui.clone();
    let chat = ui.clone();
    let mobile_rail = ui.clone();
    let dismiss = ui.intent_dispatch();
    view()
        .flex_1()
        .min_h(px(0.))
        .bg(rgb(0xffffff))
        .text_color(rgb(INK))
        .child(when(
            move || data.get().scope.provenance == Provenance::Example,
            preview_mark,
        ))
        .child(when(
            move || data.get().list_status.is_some(),
            move || {
                text(move || {
                    format!(
                        "{}{}",
                        crate::lang::copy("会话状态未确认：", "Conversation status unconfirmed: "),
                        crate::lang::display_status(
                            crate::lang::english(),
                            &data.get().list_status.unwrap_or_default()
                        )
                    )
                })
                .px_3()
                .py_2()
                .text_size(px(13.))
                .bg(rgb(TINT))
                .text_color(rgb(INK))
            },
        ))
        .child(
            crate::low_window_probe!("message-row", view())
                .flex_1()
                .min_h(px(0.))
                .flex_row()
                .child(when(
                    move || desktop_rail(data),
                    move || desktop_navigation(desktop_rail_ui.clone()),
                ))
                .child(when(
                    move || !narrow() || !data.get().mobile_thread,
                    move || {
                        view()
                            .w(|| {
                                if narrow() {
                                    window().width
                                } else {
                                    px((window().width.0 * 0.24).clamp(300., 372.))
                                }
                            })
                            .style_when(narrow, |s| s.flex_1())
                            .min_w(px(0.))
                            .min_h(px(0.))
                            .border_r_1()
                            .border_color(rgb(LINE))
                            .child({
                                let tiny_directory = directory.clone();
                                let ordinary_directory = directory.clone();
                                when(
                                    move || {
                                        data.get().scope.provenance == Provenance::Live
                                            && tiny_desktop()
                                    },
                                    move || {
                                        crate::low_window_probe!("list-viewport", scroll())
                                            .flex_1()
                                            .min_h(px(0.))
                                            .min_w(px(0.))
                                            .child(
                                                view().h(px(370.)).child(session_list::list(
                                                    tiny_directory.clone(),
                                                )),
                                            )
                                    },
                                )
                                .otherwise(move || session_list::list(ordinary_directory.clone()))
                            })
                    },
                ))
                .child(when(
                    move || !narrow() || data.get().mobile_thread,
                    move || {
                        let normal_chat = chat.clone();
                        let tiny_chat = chat.clone();
                        let normal_render = render_thread.clone();
                        let tiny_render = render_thread.clone();
                        when(
                            move || {
                                data.get().scope.provenance == Provenance::Live && tiny_desktop()
                            },
                            move || {
                                crate::low_window_probe!("thread-scroll", scroll())
                                    .flex_1()
                                    .min_h(px(0.))
                                    .min_w(px(0.))
                                    .child(
                                        view()
                                            .h(px(520.))
                                            .min_h(px(520.))
                                            .child(tiny_render(tiny_chat.clone())),
                                    )
                            },
                        )
                        .otherwise(move || normal_render(normal_chat.clone()))
                    },
                )),
        )
        .child(when(
            move || {
                !desktop_rail(data)
                    && !data.get().mobile_thread
                    && (data.get().scope.provenance == Provenance::Example
                        || keyboard_height().0 == 0.)
            },
            move || rail(mobile_rail.clone(), false, true),
        ))
        .child(when(
            move || data.get().notice.is_some(),
            move || {
                let dismiss = dismiss.clone();
                view()
                    .flex_row()
                    .items_center()
                    .gap_2()
                    .p_3()
                    .bg(rgb(TINT))
                    .child(
                        text(move || {
                            crate::lang::display_status(
                                crate::lang::english(),
                                &data.get().notice.unwrap_or_default(),
                            )
                        })
                        .flex_1()
                        .text_size(px(13.)),
                    )
                    .child(
                        button()
                            .on_press(move || dismiss(Intent::DismissNotice))
                            .px_2()
                            .py_1()
                            .rounded(px(8.))
                            .bg(rgb(GOLD))
                            .child(text(crate::lang::known_label("关闭")).text_size(px(13.))),
                    )
            },
        ))
}

/// Optional side-panel slot. This is an independent display composition, not
/// a service, authorization, identity change or formal application entrypoint.
/// With no open panel the original message renderer is used.
pub fn screen_with_panel_slot<P, E>(
    ui: Presentation,
    open: impl Fn() -> bool + Clone + 'static,
    panel: P,
) -> impl IntoElement
where
    P: Fn() -> E + Clone + 'static,
    E: IntoElement + 'static,
{
    let data = ui.data;
    let scope = ui.scope.clone();
    view().flex_1().child(
        when(
            move || data.get().scope == scope && data.get().account.id == scope.account_id,
            move || {
                let open = open.clone();
                let panel = panel.clone();
                screen_shell(ui.clone(), move |ui| {
                    let original = ui.clone();
                    let open = open.clone();
                    let panel = panel.clone();
                    view().flex_1().min_w(px(0.)).child(
                        when(open, move || thread_with_panel(ui.clone(), panel.clone()))
                            .otherwise(move || thread(original.clone())),
                    )
                })
            },
        )
        .otherwise(|| {
            text(crate::lang::known_label(
                "当前会话范围已失效，请重新打开消息。",
            ))
            .text_color(rgb(MUTED))
            .p_3()
        }),
    )
}

fn thread_with_panel<P, E>(ui: Presentation, panel: P) -> impl IntoElement
where
    P: Fn() -> E + Clone + 'static,
    E: IntoElement + 'static,
{
    let data = ui.data;
    let header_ui = ui.clone();
    let history_ui = ui.clone();
    let composer_ui = ui.clone();
    view().flex_1().min_w(px(0.)).child(each(
        move || data.get().selected_id.into_iter().collect::<Vec<_>>(),
        |id| id.clone(),
        move |id, _| {
            let conversation = id.get_untracked();
            let history_target = conversation.clone();
            let history_ui = history_ui.clone();
            let wide = panel.clone();
            let narrow_panel = panel.clone();
            view()
                .flex_1()
                .min_w(px(0.))
                .child(chat_header::header(&header_ui))
                .child(
                    view()
                        .flex_1()
                        .min_w(px(0.))
                        .flex_row()
                        .child(
                            view()
                                .flex_1()
                                .min_w(px(0.))
                                .child(chat_header::announcement(&header_ui))
                                // The true empty-file reference uses the
                                // text-only greeting at the head of the thread.
                                // Only a successfully read empty thread may
                                // render it; errors still use the original view.
                                .child(
                                    when(
                                        move || {
                                            data.get().selected().is_some_and(|entry| {
                                                entry.thread_phase == model::ReadPhase::Ready
                                                    && entry.messages.is_empty()
                                            })
                                        },
                                        move || {
                                            view().flex_1().items_center().pt(px(39.)).child(
                                                text(move || {
                                                    data.get().selected().map_or_else(
                                                        String::new,
                                                        |entry| {
                                                            if crate::lang::english() {
                                                                format!(
                                                                    "Say hello to {}",
                                                                    entry.title
                                                                )
                                                            } else {
                                                                format!(
                                                                    "和{}打个招呼吧",
                                                                    entry.title
                                                                )
                                                            }
                                                        },
                                                    )
                                                })
                                                .text_size(px(14.))
                                                .text_color(rgb(MUTED)),
                                            )
                                        },
                                    )
                                    .otherwise(move || {
                                        message_bubble::history(
                                            history_ui.clone(),
                                            history_target.clone(),
                                        )
                                    }),
                                )
                                .child(composer::composer(&composer_ui, conversation)),
                        )
                        // The wide reference reserves 320px of real thread
                        // space. Compact and mobile render the same actual
                        // panel above the thread without resizing the header.
                        .child(when(
                            || window().width.0 > 1140.,
                            move || view().w(px(320.)).flex_shrink_0().child(wide()),
                        ))
                        .child(when(
                            || window().width.0 <= 1140.,
                            move || {
                                view()
                                    .absolute()
                                    .top(px(0.))
                                    .bottom(px(0.))
                                    .right(px(0.))
                                    .w(|| px(window().width.0.min(320.)))
                                    .shadow([BoxShadow {
                                        offset_x: px(-5.),
                                        offset_y: px(0.),
                                        blur: px(20.),
                                        spread: px(0.),
                                        color: rgba(0x22222211).into(),
                                        inset: false,
                                    }])
                                    .child(narrow_panel())
                            },
                        )),
                )
        },
    ))
}

/// The formal sidebars keep the same live history/composer mounted while a
/// panel opens or closes. A width change must not remount the list or discard
/// its scroll position, pending draft, or keyboard reserve.
pub fn screen_with_live_panel_slot<P, E>(
    ui: Presentation,
    open: impl Fn() -> bool + Clone + 'static,
    panel: P,
) -> impl IntoElement
where
    P: Fn() -> E + Clone + 'static,
    E: IntoElement + 'static,
{
    let data = ui.data;
    let scope = ui.scope.clone();
    view()
        .flex_1()
        .min_h(px(0.))
        .child(first_chat::banner(scope.provenance))
        .child(
            when(
                move || data.get().scope == scope && data.get().account.id == scope.account_id,
                move || {
                    let open = open.clone();
                    let panel = panel.clone();
                    screen_shell(ui.clone(), move |ui| {
                        let original = ui.clone();
                        let open = open.clone();
                        let panel = panel.clone();
                        view().flex_1().min_h(px(0.)).min_w(px(0.)).child(
                            when(
                                move || data.get().selected_id.is_some(),
                                move || {
                                    live_thread_with_panel(ui.clone(), open.clone(), panel.clone())
                                },
                            )
                            .otherwise(move || thread(original.clone())),
                        )
                    })
                },
            )
            .otherwise(|| {
                text(crate::lang::known_label(
                    "当前会话范围已失效，请重新打开消息。",
                ))
                .text_color(rgb(MUTED))
                .p_3()
            }),
        )
}

fn live_thread_with_panel<P, E>(
    ui: Presentation,
    open: impl Fn() -> bool + Clone + 'static,
    panel: P,
) -> impl IntoElement
where
    P: Fn() -> E + Clone + 'static,
    E: IntoElement + 'static,
{
    let data = ui.data;
    view().flex_1().min_h(px(0.)).min_w(px(0.)).child(each(
        move || data.get().selected_id.into_iter().collect::<Vec<_>>(),
        |id| id.clone(),
        move |id, _| {
            let conversation = id.get_untracked();
            let wide_open = open.clone();
            let narrow_open = open.clone();
            let wide = panel.clone();
            let compact_panel = panel.clone();
            view()
                .flex_1()
                .min_h(px(0.))
                .min_w(px(0.))
                .child(chat_header::header(&ui))
                .child(when(
                    move || data.get().scope.provenance == Provenance::Live
                        && data.get().selected().is_some_and(|c| c.kind == model::ConversationKind::Group),
                    move || {
                        view()
                            .px(px(12.))
                            .py(px(8.))
                            .gap_1()
                            .bg(rgb(TINT))
                            .child(text(crate::lang::known_label("所有成员要同时在线，离线期间收不到消息。所有成员须互相连接，仅支持文字。"))
                                .text_size(px(12.)))
                            .child(text(move || data.get().selected().and_then(|c| c.connection_note.clone()).unwrap_or_else(|| crate::lang::known("连接尚未确认。").into()))
                                .text_size(px(12.)))
                    },
                ))
                .child(
                    view()
                        .flex_1()
                        .min_h(px(0.))
                        .min_w(px(0.))
                        .flex_row()
                        .child(
                            view()
                                .flex_1()
                                .min_h(px(0.))
                                .min_w(px(0.))
                                .child(chat_header::announcement(&ui))
                                .child(message_bubble::history(ui.clone(), conversation.clone()))
                                .child(composer::composer(&ui, conversation)),
                        )
                        .child(when(
                            move || wide_open() && window().width.0 > 1140.,
                            move || view().w(px(320.)).flex_shrink_0().child(wide()),
                        ))
                        .child(when(
                            move || narrow_open() && window().width.0 <= 1140.,
                            move || {
                                view()
                                    .absolute()
                                    .top(px(0.))
                                    .bottom(px(0.))
                                    .right(px(0.))
                                    .w(|| px(window().width.0.min(320.)))
                                    .shadow([BoxShadow {
                                        offset_x: px(-5.),
                                        offset_y: px(0.),
                                        blur: px(20.),
                                        spread: px(0.),
                                        color: rgba(0x22222211).into(),
                                        inset: false,
                                    }])
                                    .child(compact_panel())
                            },
                        )),
                )
        },
    ))
}
