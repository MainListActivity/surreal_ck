//! 应用自己的控件风格；页面不重复定义颜色，颜色统一取自 theme.json 的语义角色。
pub mod icons;
pub mod meeting;

/// 消息页会话栏宽度，其余空间给聊天内容。
pub const SESSION_COLUMN: f32 = 300.0;
/// 设置、通讯录、会议等内容页的最大宽度，避免长行。
pub const CONTENT_MAX: f32 = 760.0;
/// 半透明品牌金，叠在明暗背景上都能表达「我发出的」和「已选中」。
pub const GOLD_TINT: u32 = 0xF5C54238;

use std::rc::Rc;

use nsh_base::{button, input, theme};
use nsh_core::{element::ImageSrc, prelude::*};

use self::icons::{Icon, MUTED, WARN};

pub fn action(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> nsh_base::ButtonElement {
    reactive_action(crate::lang::known_label(label), disabled, press)
}

pub fn reactive_action(
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> nsh_base::ButtonElement {
    action_control(label, disabled, press, None)
}

// The two file controls use the same real action; the name only attaches
// a geometry witness in the isolated Linux fixture.
pub(crate) fn file_panel_action(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    action_control(
        crate::lang::known_label(label),
        disabled,
        press,
        Some(label),
    )
}

fn action_control(
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
    probe: Option<&'static str>,
) -> nsh_base::ButtonElement {
    let disabled = Rc::new(disabled);
    let gate = disabled.clone();
    let control = button();
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    ))]
    let control = if let Some(name) = probe.filter(|_| crate::low_window_probe::enabled()) {
        let reference = element_ref();
        crate::low_window_probe::measure(name, reference);
        control.element_ref(&reference)
    } else {
        control
    };
    control
        .style_when(
            move || probe.is_some() && cfg!(all(feature = "desktop", not(target_os = "android"))),
            |style| {
                style
                    .min_h(px(44.))
                    .flex_shrink_0()
                    .items_center()
                    .justify_center()
            },
        )
        .disabled(move || gate())
        .on_press(press)
        .self_start()
        .px_4()
        .py_2()
        .rounded(px(8.0))
        .bg(move || theme().primary)
        .hover(|s| s.opacity(0.9))
        .active(|s| {
            s.opacity(0.85)
                .scale(if reduce_motion() { 1. } else { 0.975 })
        })
        .transition()
        .duration(|| crate::motion::duration(150.))
        // 禁用态换成中性底与中性字：半透明金色像「加载中」或「坏了」，
        // 墨黑字在暗色中性底上又看不见，所以文字颜色随禁用状态切换。
        .disabled_style(|s| s.bg(theme().muted))
        .child(
            text(move || label().to_owned())
                .text_size(px(14.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || {
                    if disabled() {
                        theme().muted_foreground
                    } else {
                        theme().primary_foreground
                    }
                }),
        )
}

pub fn field(value: Signal<String>, placeholder: &'static str) -> impl IntoElement {
    reactive_field(value, crate::lang::known_label(placeholder))
}

pub fn reactive_field(
    value: Signal<String>,
    placeholder: impl Fn() -> &'static str + 'static,
) -> impl IntoElement {
    input()
        .value(move || value.get())
        .on_change(move |s: &str| value.set(s.to_owned()))
        .placeholder(placeholder)
        .flex_1()
        .px_3()
        .py_2()
        .border_1()
        .border_color(move || theme().input)
        .rounded(px(8.0))
        .bg(move || theme().card)
        .text_color(move || theme().foreground)
        .text_size(px(15.0))
}

/// 带放大镜图标的搜索框。
pub fn search_field(value: Signal<String>, placeholder: &'static str) -> impl IntoElement {
    reactive_search_field(value, crate::lang::known_label(placeholder))
}

pub fn reactive_search_field(
    value: Signal<String>,
    placeholder: impl Fn() -> &'static str + 'static,
) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .px_3()
        .h(px(39.))
        .rounded(px(11.))
        .bg(move || theme().muted)
        .child(Icon::Search.view(MUTED, 16.0))
        .child(
            input()
                .value(move || value.get())
                .on_change(move |s: &str| value.set(s.to_owned()))
                .placeholder(placeholder)
                .flex_1()
                .py_2()
                .text_color(move || theme().foreground)
                .text_size(px(14.0)),
        )
}

pub fn brand_mark(size: f32) -> impl IntoElement {
    crate::motion::cat(size)
}

/// 窄屏优先给会话操作、编辑器、文件确认和底栏留空间。内容较长时由外层滚动。
#[cfg(any(test, feature = "experimental-enterprise-signaling"))]
pub(crate) fn message_list_height(narrow: bool, available: f32) -> f32 {
    if narrow {
        (available - 720.).clamp(72., 245.)
    } else {
        245.
    }
}

#[test]
fn compact_chat_keeps_space_for_actions() {
    assert_eq!(message_list_height(true, 826.), 106.);
    assert_eq!(message_list_height(true, 510.), 72.);
    assert_eq!(message_list_height(true, 1100.), 245.);
    assert_eq!(message_list_height(false, 720.), 245.);
}

/// Direct and workspace chats share one editor. Both keyboard and button
/// submissions use the same live-session checks.
pub fn composer(
    value: impl Fn() -> String + 'static,
    change: impl Fn(&str) + 'static,
    disabled: impl Fn() -> bool + 'static,
    send: impl Fn() + 'static,
) -> impl IntoElement {
    let expanded = signal(false);
    let amount = signal(0f32);
    let generation = signal(0u64);
    let disabled = Rc::new(disabled);
    let gate = disabled.clone();
    let submit = Rc::new(move || {
        if !gate() {
            send()
        }
    });
    let enter = submit.clone();
    view()
        .p_3()
        .gap_2()
        .rounded(px(18.))
        .border_1()
        .border_color(move || theme().input)
        .bg(move || theme().card)
        .shadow_sm()
        .child(
            view()
                .flex_row()
                .h(move || {
                    let h = (window().height.0 - keyboard_height().0).max(132.);
                    let small = (h * 0.065).clamp(46., 78.);
                    px(small + (h * 0.35 - small) * amount.get())
                })
                .child(
                    input()
                        .multiline(true)
                        .submit_behavior(SubmitBehavior::Submit)
                        .value(value)
                        .on_change(change)
                        .on_submit(move |_: &str| enter())
                        .placeholder(crate::lang::known_label(
                            crate::first_screen::COMPOSER_PLACEHOLDER,
                        ))
                        .flex_1()
                        .text_color(move || theme().foreground)
                        .text_size(px(15.)),
                )
                .child(
                    button()
                        .accessibility_label(crate::lang::known_a11y("切换输入框大小"))
                        .self_start()
                        .p_1()
                        .on_press(move || {
                            expanded.update(|v| *v = !*v);
                            generation.update(|id| *id += 1);
                            let id = generation.get_untracked();
                            let from = amount.get_untracked();
                            let to = if expanded.get_untracked() { 1. } else { 0. };
                            crate::motion::tween(260., move |t| {
                                if id != generation.get_untracked() {
                                    return false;
                                }
                                amount.set(from + (to - from) * t * t * (3. - 2. * t));
                                true
                            });
                        })
                        .child(
                            image(ImageSrc::svg_markup(include_str!(
                                "../../assets/icons/maximize-2.svg"
                            )))
                            .w(px(20.))
                            .h(px(20.)),
                        ),
                ),
        )
        .child(
            view().flex_row().justify_end().child(
                button()
                    .accessibility_label(crate::lang::known_a11y(crate::first_screen::SEND_LABEL))
                    .disabled(move || disabled())
                    .on_press(move || submit())
                    .h(px(37.))
                    .px_4()
                    .rounded(px(11.))
                    .items_center()
                    .justify_center()
                    .bg(move || theme().primary)
                    .disabled_style(|s| s.opacity(0.5))
                    .hover(|s| s.opacity(0.9))
                    .active(|s| s.scale(if reduce_motion() { 1. } else { 0.975 }))
                    .transition()
                    .duration(|| crate::motion::duration(150.))
                    .child(
                        text(crate::lang::known_label("发送"))
                            .text_size(px(14.))
                            .text_color(move || theme().primary_foreground),
                    ),
            ),
        )
}

/// 次要说明文字。
pub fn note(content: impl Fn() -> String + 'static) -> impl IntoElement {
    text(content)
        .text_size(px(13.0))
        .text_color(move || theme().muted_foreground)
}

/// 单选项：只改变选择，不触发任何网络请求。
/// 选中状态同时用实心圆点、主色描边和无障碍名称「…，已选中」表达，不只依赖颜色。
#[allow(dead_code)]
pub fn radio(
    label: &'static str,
    selected: impl Fn() -> bool + Copy + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    reactive_radio(crate::lang::known_label(label), selected, disabled, press)
}

pub fn reactive_radio(
    label: impl Fn() -> &'static str + Copy + 'static,
    selected: impl Fn() -> bool + Copy + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(move || {
            Some(SharedString::from(if selected() {
                if crate::lang::english() {
                    format!("{}, selected", label())
                } else {
                    format!("{}，已选中", label())
                }
            } else {
                label().to_owned()
            }))
        })
        .disabled(disabled)
        .on_press(press)
        .flex_row()
        .items_center()
        .gap_2()
        .px_3()
        .py_2()
        .border_1()
        .border_color(move || {
            if selected() {
                theme().ring
            } else {
                theme().border
            }
        })
        .rounded(px(8.0))
        .bg(move || {
            if selected() {
                theme().accent
            } else {
                theme().card
            }
        })
        .hover(|s| s.opacity(0.85))
        .disabled_style(|s| s.opacity(0.45))
        .child(
            view()
                .w(px(16.0))
                .h(px(16.0))
                .rounded_full()
                .border_1()
                .border_color(move || {
                    if selected() {
                        theme().ring
                    } else {
                        theme().input
                    }
                })
                .items_center()
                .justify_center()
                .child(
                    view()
                        .w(px(8.0))
                        .h(px(8.0))
                        .rounded_full()
                        .bg(move || theme().ring)
                        .style_when(move || !selected(), |style| style.hidden()),
                ),
        )
        .child(
            text(label)
                .text_size(px(14.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || theme().foreground),
        )
}

fn emphasis(on: bool) -> AdaptiveColor {
    if on {
        theme().foreground
    } else {
        theme().muted_foreground
    }
}

/// 分段控件中的一项：选中项是浮起的卡片色，轨道由调用方用 segment_track 提供。
pub fn segment(
    label: &'static str,
    selected: impl Fn() -> bool + Copy + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    reactive_segment(crate::lang::known_label(label), selected, press)
}

pub fn reactive_segment(
    label: impl Fn() -> &'static str + 'static,
    selected: impl Fn() -> bool + Copy + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .selected(selected)
        .on_press(press)
        .flex_1()
        .items_center()
        .justify_center()
        .px_3()
        .py_1()
        .rounded(px(7.0))
        .hover(|s| s.opacity(0.85))
        .selected_style(|s| s.bg(theme().card))
        .child(
            text(label)
                .text_size(px(13.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || emphasis(selected())),
        )
}

/// 分段控件的轨道。
pub fn segment_track() -> View {
    view()
        .flex_row()
        .p_1()
        .gap_1()
        .rounded(px(9.0))
        .bg(move || theme().muted)
}

/// 次要按钮，例如取消、返回。
pub fn secondary(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    secondary_control(
        label,
        crate::lang::known_label(label),
        disabled,
        press,
        false,
    )
}

#[cfg(feature = "experimental-enterprise-signaling")]
pub(crate) fn fixed_secondary(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    secondary_control(
        label,
        crate::lang::known_label(label),
        disabled,
        press,
        true,
    )
}

// Keep file selection controls aligned without changing the width,
// appearance or behavior of other secondary actions.
pub(crate) fn file_panel_secondary(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    crate::low_window_probe!(
        label,
        secondary_control(
            label,
            crate::lang::known_label(label),
            disabled,
            press,
            false
        )
    )
    .style_when(
        || cfg!(all(feature = "desktop", not(target_os = "android"))),
        |style| {
            style
                .min_h(px(44.))
                .flex_shrink_0()
                .items_center()
                .justify_center()
        },
    )
}

pub fn reactive_secondary(
    _witness: &'static str,
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    secondary_control(_witness, label, disabled, press, false)
}

fn secondary_control(
    _witness: &'static str,
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
    fixed: bool,
) -> nsh_base::ButtonElement {
    let control = button();
    #[cfg(all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-signaling"
    ))]
    let control = if crate::identity_ui::account_layout_witness_enabled(_witness) {
        let reference = element_ref();
        crate::identity_ui::account_layout_measure(_witness, reference);
        control.element_ref(&reference)
    } else {
        control
    };
    control
        .disabled(disabled)
        .on_press(press)
        .self_start()
        .style_when(
            move || fixed,
            |s| {
                s.flex_1()
                    .min_h(px(44.))
                    .self_stretch()
                    .items_center()
                    .justify_center()
            },
        )
        .px_4()
        .py_2()
        .rounded(px(8.0))
        .border_1()
        .border_color(move || theme().input)
        .bg(move || theme().card)
        .hover(|s| s.bg(theme().muted))
        .active(|s| {
            s.opacity(0.85)
                .scale(if reduce_motion() { 1. } else { 0.975 })
        })
        .transition()
        .duration(|| crate::motion::duration(150.))
        .disabled_style(|s| s.bg(theme().muted).opacity(0.55))
        .child(
            text(label)
                .text_size(px(14.0))
                .text_color(move || theme().foreground),
        )
}

/// 危险操作的次要按钮：红字描边，不使用整块红底以免喧宾夺主。
pub fn danger(
    label: &'static str,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    reactive_danger(crate::lang::known_label(label), disabled, press)
}

pub fn reactive_danger(
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .disabled(disabled)
        .on_press(press)
        .self_start()
        .px_3()
        .py_1()
        .rounded(px(8.0))
        .border_1()
        .border_color(move || theme().destructive)
        .hover(|s| s.opacity(0.85))
        .active(|s| {
            s.opacity(0.85)
                .scale(if reduce_motion() { 1. } else { 0.975 })
        })
        .transition()
        .duration(|| crate::motion::duration(150.))
        .disabled_style(|s| s.opacity(0.4))
        .child(
            text(label)
                .text_size(px(13.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || theme().destructive),
        )
}

pub fn page_title(label: &'static str) -> impl IntoElement {
    reactive_page_title(crate::lang::known_label(label))
}

pub fn reactive_page_title(label: impl Fn() -> &'static str + 'static) -> impl IntoElement {
    text(label)
        .text_size(px(22.0))
        .font_weight(FontWeight::BOLD)
        .text_color(move || theme().foreground)
}

/// 内容页标题区：标题加一行说明。
pub fn page_header(
    title: &'static str,
    subtitle: impl Fn() -> String + 'static,
) -> impl IntoElement {
    reactive_page_header(crate::lang::known_label(title), subtitle)
}

pub fn reactive_page_header(
    title: impl Fn() -> &'static str + 'static,
    subtitle: impl Fn() -> String + 'static,
) -> impl IntoElement {
    view()
        .gap_1()
        .child(reactive_page_title(title))
        .child(note(subtitle))
}

/// 分组小标题，例如「进行中」「关于」。
pub fn section_label(label: &'static str) -> impl IntoElement {
    reactive_section_label(crate::lang::known_label(label))
}

pub fn reactive_section_label(label: impl Fn() -> &'static str + 'static) -> impl IntoElement {
    text(label)
        .text_size(px(13.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(move || theme().muted_foreground)
}

/// 浮起的卡片容器：设置分组、会议入口等。调用方继续追加子元素。
pub fn card() -> View {
    view()
        .gap_3()
        .p_4()
        .rounded(px(18.0))
        .border_1()
        .border_color(move || theme().border)
        .bg(move || theme().card)
}

/// 卡片里的一行：左侧标题与说明，右侧放控件。
pub fn card_row(
    title: impl Fn() -> String + 'static,
    detail: impl Fn() -> String + 'static,
) -> View {
    view().flex_row().items_center().gap_3().child(
        view()
            .flex_1()
            .gap_1()
            .child(
                text(title)
                    .text_size(px(15.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(move || theme().foreground),
            )
            .child(note(detail)),
    )
}

/// 空状态：图标、标题和一句说明，居中放置。
pub fn empty_state(
    icon: Icon,
    title: impl Fn() -> String + 'static,
    body: impl Fn() -> String + 'static,
) -> View {
    view()
        .items_center()
        .justify_center()
        .gap_2()
        .p(px(24.0))
        .child(
            view()
                .w(px(48.0))
                .h(px(48.0))
                .rounded(px(14.0))
                .items_center()
                .justify_center()
                .bg(move || theme().muted)
                .child(icon.view(MUTED, 24.0)),
        )
        .child(
            text(title)
                .text_size(px(15.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_center()
                .text_color(move || theme().foreground),
        )
        .child(
            text(body)
                .text_size(px(13.0))
                .text_center()
                .text_color(move || theme().muted_foreground),
        )
}

/// 圆形头像：只显示真实名称的首字，不生成示例人像。
pub fn avatar(initial: impl Fn() -> String + 'static, size: f32) -> impl IntoElement {
    view()
        .w(px(size))
        .h(px(size))
        .rounded_full()
        .items_center()
        .justify_center()
        .bg(move || theme().accent)
        .child(
            text(initial)
                .text_size(px((size * 0.4).round()))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(move || theme().accent_foreground),
        )
}

/// 状态点加文字，状态不只依赖颜色。
pub fn status_dot(
    label: impl Fn() -> String + 'static,
    alert: impl Fn() -> bool + Copy + 'static,
) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .child(view().w(px(8.0)).h(px(8.0)).rounded_full().bg(move || {
            if alert() {
                theme().destructive
            } else {
                theme().input
            }
        }))
        .child(note(label))
}

/// 警示条：预览版、风险提示。颜色取主题的 accent，明暗模式都可读。
pub fn warning_card(message: &'static str) -> impl IntoElement {
    reactive_warning_card(crate::lang::known_label(message))
}

pub fn reactive_warning_card(message: impl Fn() -> &'static str + 'static) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_3()
        .p_3()
        .rounded(px(10.0))
        .border_1()
        .border_color(move || theme().ring)
        .bg(move || theme().accent)
        .child(Icon::Warning.view(WARN, 18.0))
        .child(
            text(message)
                .flex_1()
                .text_size(px(13.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(move || theme().accent_foreground),
        )
}

/// 说明条：某项能力暂不可用、需要先登录等中性提示，比散落的一行灰字更容易注意到。
pub fn notice(message: impl Fn() -> String + 'static) -> impl IntoElement {
    view()
        .flex_row()
        .items_center()
        .gap_2()
        .px_3()
        .py_2()
        .rounded(px(10.0))
        .bg(move || theme().muted)
        .child(Icon::Warning.view(MUTED, 16.0))
        .child(
            text(message)
                .flex_1()
                .text_size(px(13.0))
                .text_color(move || theme().muted_foreground),
        )
}
