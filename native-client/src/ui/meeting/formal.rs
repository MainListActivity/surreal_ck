//! Formal native presentation for W02/D08/D09. The existing MeetingState and
//! the host still own permission, command, device and authoritative room data.
use std::rc::Rc;

use nsh_base::{button, dialog, input};
use nsh_core::{element::ImageSrc, prelude::*};
use surreal_ck_native_identity::meeting::{valid_code, valid_v2_code};

use super::{DeviceState, EdgeStatus, MeetingCommand, MeetingState, MeetingView, RoomSnapshot};
use crate::first_screen::{IdentitySummary, MEETING_JOIN, MEETING_START};
use crate::lang;

pub(super) fn accessible(
    label: impl Fn() -> &'static str + Copy + 'static,
) -> impl Fn() -> Option<SharedString> + Copy + 'static {
    move || Some(SharedString::from(label()))
}

const INK: u32 = 0x202127;
const MUTED: u32 = 0x70737c;
const SURFACE: u32 = 0xf5f6f8;
const GOLD: u32 = 0xffda46;

/// The identity pump's observed, authenticated workspace and epoch. The
/// meeting actor already rejects its own stale generation; this is only the
/// lifetime of local presentation requests and input, not a new permission.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct MeetingUiScope {
    pub identity_epoch: u64,
    pub actor_generation: u64,
    pub workspace: String,
    pub member_id: String,
}

impl MeetingUiScope {
    pub(crate) fn matches(&self, view: &MeetingView) -> bool {
        view.local_member.as_deref() == Some(self.member_id.as_str())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PrejoinRequest {
    pub scope: MeetingUiScope,
    pub local_member: Option<String>,
    pub command: MeetingCommand,
}

impl PrejoinRequest {
    pub fn new(scope: MeetingUiScope, view: &MeetingView, command: MeetingCommand) -> Self {
        Self {
            scope,
            local_member: view.local_member.clone(),
            command,
        }
    }

    pub(super) fn valid_for(&self, current: Option<&MeetingUiScope>, view: &MeetingView) -> bool {
        current == Some(&self.scope)
            && self.scope.matches(view)
            && self.local_member == view.local_member
    }

    pub(super) fn key(&self) -> (MeetingUiScope, Option<String>, String) {
        (
            self.scope.clone(),
            self.local_member.clone(),
            match &self.command {
                MeetingCommand::Create => "create".into(),
                MeetingCommand::CreateFor { member_id } => format!("member:{member_id}"),
                MeetingCommand::Join { room_code } => format!("join:{room_code}"),
                _ => "unsupported".into(),
            },
        )
    }

    pub(super) fn title(&self, view: &MeetingView, english: bool) -> String {
        match &self.command {
            MeetingCommand::Create => {
                lang::select(english, "发起新会议", "Start a new meeting").into()
            }
            MeetingCommand::CreateFor { member_id } => view
                .contacts
                .iter()
                .find(|contact| &contact.member_id == member_id)
                .map(|contact| {
                    if english {
                        format!("Start a meeting with {}", contact.name)
                    } else {
                        format!("与 {} 发起会议", contact.name)
                    }
                })
                .unwrap_or_else(|| {
                    lang::select(
                        english,
                        "与所选工作区成员发起会议",
                        "Start a meeting with the selected workspace member",
                    )
                    .into()
                }),
            MeetingCommand::Join { room_code } => {
                if english {
                    format!("Join meeting · {room_code}")
                } else {
                    format!("加入会议 · {room_code}")
                }
            }
            _ => lang::select(english, "会议请求未确认", "Meeting request not confirmed").into(),
        }
    }
}

/// Presentation witness of a snapshot accepted from the current actor.
/// A prior room still in MeetingView is never sufficient on its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomReceipt {
    identity_epoch: u64,
    actor_generation: u64,
    member_id: String,
    room_id: String,
    local_join_id: String,
}

impl RoomReceipt {
    pub(crate) fn from_snapshot(
        epoch: u64,
        generation: u64,
        snapshot: &RoomSnapshot,
        view: &MeetingView,
    ) -> Option<Self> {
        let member_id = view.local_member.as_ref()?;
        let join_id = snapshot.local_join_id.as_ref()?;
        if !view.active()
            || view.room.as_ref() != Some(snapshot)
            || !snapshot.members.iter().any(|member| {
                member.is_local && &member.member_id == member_id && &member.join_id == join_id
            })
        {
            return None;
        }
        Some(Self {
            identity_epoch: epoch,
            actor_generation: generation,
            member_id: member_id.clone(),
            room_id: snapshot.room_id.clone(),
            local_join_id: join_id.clone(),
        })
    }

    fn matches(&self, scope: &MeetingUiScope, view: &MeetingView) -> bool {
        self.identity_epoch == scope.identity_epoch
            && self.actor_generation == scope.actor_generation
            && self.member_id == scope.member_id
            && scope.matches(view)
            && view.active()
            && view.room.as_ref().is_some_and(|room| {
                room.room_id == self.room_id
                    && room.local_join_id.as_ref() == Some(&self.local_join_id)
                    && room.members.iter().any(|member| {
                        member.is_local
                            && member.member_id == self.member_id
                            && member.join_id == self.local_join_id
                    })
            })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PendingEntry {
    pub request: PrejoinRequest,
    pub microphone: bool,
}

#[derive(Clone, Copy)]
pub struct EntryContext {
    pub scope: Signal<Option<MeetingUiScope>>,
    pub prejoin: Signal<Option<PrejoinRequest>>,
    pub pending: Signal<Option<PendingEntry>>,
    pub room_receipt: Signal<Option<RoomReceipt>>,
    pub invites_ready: Signal<bool>,
    pub marker: bool,
}

impl EntryContext {
    pub(crate) fn active_room(self, view: &MeetingView) -> bool {
        self.scope.get().as_ref().is_some_and(|scope| {
            self.room_receipt
                .get()
                .is_some_and(|receipt| receipt.matches(scope, view))
        })
    }
}

pub(super) fn normalized_code(draft: &str) -> Option<String> {
    let code = draft.trim().to_ascii_uppercase();
    (valid_code(&code) || valid_v2_code(&code)).then_some(code)
}

pub(crate) fn ready_shell(summary: &IdentitySummary, guest: bool) -> bool {
    summary.signed_in && !summary.loading && summary.workspace_slug.is_some() && !guest
}

pub(crate) fn page_width() -> Points {
    let w = window().width.0;
    let rail = if crate::shell::narrow() {
        0.
    } else if w <= 1140. {
        72.
    } else {
        84.
    };
    px((w - rail - w * 0.1).clamp(0., 720.))
}

pub(crate) fn page_padding() -> Points {
    // The real signed-in shell already has a normal 49px workspace row.
    // Preserve that row (and any extra privacy/status notices), but remove
    // the redundant part of the design's original viewport top whitespace.
    px((window().width.0 * 0.05 - 49.).max(0.))
}

#[derive(Clone, Copy)]
enum Icon {
    Chat,
    Video,
    Users,
    Folder,
    Settings,
}

fn glyph(icon: Icon, size: f32, color: &str) -> impl IntoElement + use<> {
    let markup = match icon {
        Icon::Video => crate::ui::icons::Icon::Video.markup(color),
        Icon::Chat => crate::ui::icons::Icon::Chat.markup(color),
        Icon::Users => crate::ui::icons::Icon::People.markup(color),
        Icon::Folder => {
            include_str!("../../../assets/icons/folder-closed.svg").replace("#484c55", color)
        }
        Icon::Settings => {
            include_str!("../../../assets/icons/settings.svg").replace("#484c55", color)
        }
    };
    image(ImageSrc::svg_markup(&markup)).w(px(size)).h(px(size))
}

pub(crate) fn rail(
    go: impl Fn(&'static str) + Copy + 'static,
    account: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    let narrow = crate::shell::narrow;
    let mut bar = view()
        .items_center()
        .gap(px(13.))
        .pt(px(18.))
        .pb(px(24.))
        .w(|| px(if window().width.0 <= 1140. { 72. } else { 84. }))
        .style_when(narrow, |s| {
            s.flex_row().w_full().justify_around().p(px(6.)).gap(px(0.))
        })
        .bg(rgb(SURFACE))
        .child(when(
            || !crate::shell::narrow(),
            move || {
                button()
                    .accessibility_label(accessible(lang::label("返回消息", "Back to messages")))
                    .on_press(move || go("消息"))
                    .mb(px(19.))
                    .child(
                        image(ImageSrc::svg_markup(include_str!(
                            "../../../assets/brand.svg"
                        )))
                        .w(px(46.))
                        .h(px(46.)),
                    )
            },
        ));
    for (name, english, icon) in [
        ("消息", "Messages", Icon::Chat),
        ("会议", "Meetings", Icon::Video),
        ("通讯录", "Contacts", Icon::Users),
        ("文件", "Files", Icon::Folder),
    ] {
        let label = lang::label(name, english);
        let active = name == "会议";
        bar = bar.child(
            crate::low_window_probe!(name, button())
                .accessibility_label(accessible(label))
                .on_press(move || go(name))
                .w(|| px(crate::lang::navigation_button_width()))
                .h(px(61.))
                .items_center()
                .justify_center()
                .gap_1()
                .rounded(px(16.))
                .bg(rgb(if active { GOLD } else { SURFACE }))
                .hover(|s| s.opacity(0.9))
                .child(
                    view()
                        .w(px(24.))
                        .h(px(24.))
                        .style_when(narrow, |s| s.translate_y(px(-3.)))
                        .child(glyph(icon, 24., if active { "#202127" } else { "#60636e" })),
                )
                .child(
                    crate::locale_label_probe!(name, text(label))
                        .text_size(px(12.))
                        .text_color(rgb(if active { INK } else { 0x60636e }))
                        .style_when(active, |s| s.font_weight(FontWeight::SEMIBOLD)),
                ),
        );
    }
    bar.child(when(|| !crate::shell::narrow(), || view().flex_1()))
        .child(
            crate::low_window_probe!("设置", button())
                .accessibility_label(accessible(lang::label("设置", "Settings")))
                .on_press(move || go("设置"))
                .w(px(44.))
                .h(px(44.))
                .mb(px(4.))
                .rounded(px(12.))
                .items_center()
                .justify_center()
                .child(glyph(Icon::Settings, 24., "#484c55")),
        )
        // The host has a verified account, but the shell summary has no
        // profile photo or online proof. Retain the real account route.
        .child(when(
            || !crate::shell::narrow(),
            move || {
                button()
                    .accessibility_label(accessible(lang::label("账号", "Account")))
                    .on_press(account)
                    .w(px(42.))
                    .h(px(42.))
                    .rounded(px(21.))
                    .bg(rgb(0xfff6d3))
                    .items_center()
                    .justify_center()
                    .child(
                        text(lang::label("我", "Me"))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(18.)),
                    )
            },
        ))
        .child(
            view()
                .absolute()
                .top(px(0.))
                .bottom(px(0.))
                .right(px(0.))
                .w(px(1.))
                .bg(rgb(0xeaeaec)),
        )
}

pub(super) fn heading() -> impl IntoElement {
    view()
        .h(px(36.))
        .justify_center()
        .mb(px(12.))
        .translate_y(px(-2.))
        .child(
            text(lang::label("会议", "Meetings"))
                .text_size(px(24.))
                .line_height(px(36.))
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(INK)),
        )
}

fn quick_card(
    label: impl Fn() -> &'static str + Copy + 'static,
    accessibility: impl Fn() -> &'static str + Copy + 'static,
    enabled: impl Fn() -> bool + Copy + 'static,
    action: impl Fn() + 'static,
) -> impl IntoElement {
    view()
        .w_full()
        .h(px(192.))
        .items_center()
        .justify_center()
        .gap(px(16.))
        .mb(px(24.))
        .rounded(px(18.))
        .bg(rgb(0xfff8dc))
        .child(glyph(Icon::Video, 38., "#202127"))
        .child(
            text(lang::label("快速会议", "Quick meeting"))
                .text_size(px(19.))
                .line_height(px(29.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(INK)),
        )
        .child(
            crate::low_window_probe!("meeting-entry", button())
                .accessibility_label(accessible(accessibility))
                .on_press(move || {
                    if enabled() {
                        action();
                    }
                })
                .disabled(move || !enabled())
                .disabled_style(|s| s.bg(rgb(0xffeca1)))
                .min_w(px(88.))
                .px(px(12.))
                .h(px(44.))
                .rounded(px(10.))
                .bg(rgb(GOLD))
                .items_center()
                .justify_center()
                .child(
                    text(label)
                        .text_size(px(14.))
                        .text_color(move || rgb(if enabled() { INK } else { MUTED })),
                ),
        )
}

pub(super) fn entry(
    state: MeetingState,
    code: Signal<String>,
    allowed: impl Fn() -> bool + Copy + 'static,
    create: impl Fn() + 'static,
    join: impl Fn(String) + 'static,
) -> impl IntoElement {
    let can_enter = move || allowed() && state.get().can_enter();
    let can_join = move || can_enter() && normalized_code(&code.get()).is_some();
    view()
        .child(quick_card(
            lang::label("发起会议", "Start meeting"),
            lang::label(MEETING_START, "Start meeting"),
            can_enter,
            create,
        ))
        .child(
            view().h(px(25.)).justify_center().mb(px(12.)).child(
                text(lang::label(MEETING_JOIN, "Join meeting"))
                    .text_size(px(17.))
                    .line_height(px(25.))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(INK)),
            ),
        )
        .child(
            view()
                .flex_row()
                .items_center()
                .gap(px(8.))
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .flex_1()
                        .min_w(px(0.))
                        .h(px(44.))
                        .px(px(16.))
                        .rounded(px(10.))
                        .bg(rgb(0xf4f5f7))
                        .focus_within(|s| {
                            s.shadow([BoxShadow {
                                offset_x: px(0.),
                                offset_y: px(0.),
                                blur: px(0.),
                                spread: px(1.),
                                color: rgba(0xe3bd3bff).into(),
                                inset: false,
                            }])
                        })
                        .child(
                            input()
                                .test_id("formal-meeting-code")
                                .value(move || code.get())
                                .on_change(move |value: &str| code.set(value.to_owned()))
                                .placeholder(lang::label("输入会议号", "Enter meeting code"))
                                .flex_1()
                                .text_size(px(14.))
                                .text_color(rgb(INK)),
                        ),
                )
                .child(
                    button()
                        .accessibility_label(accessible(lang::label("加入", "Join")))
                        .on_press(move || {
                            if can_enter()
                                && let Some(code) = normalized_code(&code.get_untracked())
                            {
                                join(code);
                            }
                        })
                        .disabled(move || !can_join())
                        .disabled_style(|s| s.bg(rgb(0xffeca1)))
                        .w(px(60.))
                        .h(px(44.))
                        .rounded(px(10.))
                        .bg(move || rgb(if can_join() { GOLD } else { 0xffeca1 }))
                        .items_center()
                        .justify_center()
                        .child(
                            text(lang::label("加入", "Join"))
                                .text_size(px(14.))
                                .text_color(move || rgb(if can_join() { INK } else { MUTED })),
                        ),
                ),
        )
}

/// Feature-off builds still use the existing authorized Web route. There is
/// no pretend native code field or native create/join button.
pub(crate) fn web_only_entry(
    enabled: impl Fn() -> bool + Copy + 'static,
    open: impl Fn() + 'static,
    notice: impl Fn() -> String + 'static,
) -> impl IntoElement {
    view()
        .gap(px(12.))
        .child(heading())
        .child(quick_card(
            lang::label("打开网页版会议", "Open web meetings"),
            lang::label(
                "在浏览器打开工作区会议",
                "Open workspace meetings in your browser",
            ),
            enabled,
            open,
        ))
        .child(
            text(lang::label(
                "当前版本的原生会议暂未开放",
                "Native meetings are not available in this version",
            ))
            .text_size(px(17.))
            .font_weight(FontWeight::BOLD)
            .text_color(rgb(INK)),
        )
        .child(text(notice).text_size(px(13.)).text_color(rgb(MUTED)))
}

/// Genuine secondary meeting controls keep a 44px touch target without
/// making disabled local checks look enabled or adding any simulated state.
pub(super) fn outlined_action(
    label: impl Fn() -> &'static str + Copy + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(accessible(label))
        .disabled(disabled)
        .on_press(press)
        .h(px(44.))
        .min_w(px(88.))
        .self_start()
        .px_3()
        .items_center()
        .justify_center()
        .rounded(px(8.))
        .border_1()
        .border_color(move || nsh_base::theme().input)
        .bg(move || nsh_base::theme().card)
        .hover(|s| s.bg(nsh_base::theme().muted))
        .disabled_style(|s| s.bg(nsh_base::theme().muted).opacity(0.55))
        .child(
            text(label)
                .text_size(px(14.))
                .text_color(move || nsh_base::theme().foreground),
        )
}

pub(super) fn action_button(
    label: impl Fn() -> &'static str + Copy + 'static,
    accessibility: impl Fn() -> &'static str + Copy + 'static,
    gold: bool,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(accessible(accessibility))
        .on_press(press)
        .disabled(disabled)
        .h(px(44.))
        .min_w(px(88.))
        .px(px(12.))
        .rounded(px(10.))
        .bg(rgb(if gold { GOLD } else { SURFACE }))
        .disabled_style(|s| s.bg(rgb(0xffeca1)))
        .items_center()
        .justify_center()
        .child(text(label).text_size(px(14.)).text_color(rgb(INK)))
}

/// Actual prejoin card. All callbacks point at the existing scoped host.
pub(super) fn prejoin_frame(
    title: impl Fn() -> String + 'static,
    marker: bool,
    content: impl IntoElement + 'static,
    footer: impl IntoElement + 'static,
    close: impl Fn() + 'static,
) -> impl IntoElement {
    let close: Rc<dyn Fn()> = Rc::new(close);
    let cancel = close.clone();
    let backdrop = close.clone();
    let escape = close.clone();
    on_key_with(
        "escape",
        KeyOptions {
            when: nsh_core::keymap::When::Always,
            ..Default::default()
        },
        move |_| escape(),
    );
    dialog().on_cancel(move || cancel()).child(
        view()
            .flex_1()
            .child(when(move || marker, || view().h(px(22.))))
            .child(
                view()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .bg(rgba(0x12162445).to_hsla())
                    .child(
                        button()
                            .absolute()
                            .inset_0()
                            .accessibility_label(accessible(lang::label("关闭会前检查背景", "Dismiss pre-meeting check")))
                            .on_press(move || backdrop()),
                    )
                    .child(
                        view()
                            .w(|| px((window().width.0 * 0.94).min(440.)))
                            .p(px(22.))
                            .gap(px(14.))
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
                            .child(
                                view()
                                    .h(px(44.))
                                    .mt(px(-5.))
                                    .mb(px(-5.))
                                    .flex_row()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        text(lang::label("会前检查", "Pre-meeting check"))
                                            .text_size(px(17.))
                                            .line_height(px(25.))
                                            .font_weight(FontWeight::BOLD),
                                    )
                                    .child(
                                        button()
                                            .accessibility_label(accessible(lang::label("关闭会前检查", "Close pre-meeting check")))
                                            .on_press(move || close())
                                            .w(px(44.))
                                            .h(px(44.))
                                            .mr(px(-5.))
                                            .rounded(px(9.))
                                            .items_center()
                                            .justify_center()
                                            .hover(|s| s.bg(rgb(SURFACE)))
                                            .child(
                                                image(ImageSrc::svg_markup(
                                                    r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.75" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>"##,
                                                ))
                                                .w(px(21.))
                                                .h(px(21.)),
                                            ),
                                    ),
                            )
                            .child(
                                text(title)
                                    .text_size(px(20.))
                                    .line_height(px(28.))
                                    .font_weight(FontWeight::BOLD),
                            )
                            .child(
                                scroll()
                                    .keyboard_taps(KeyboardTaps::Handled)
                                    .max_h(|| {
                                        px((window().height.0 - keyboard_height().0 - 210.)
                                            .max(100.))
                                    })
                                    .child(content),
                            )
                            .child(footer),
                    ),
            ),
    )
}

/// No device image or "camera on" preference is invented. A genuine active
/// local device check remains below this card, in the old host's controls.
pub(super) fn prejoin_stage() -> impl IntoElement {
    view()
        .w_full()
        .h(px(177.))
        .gap(px(16.))
        .items_center()
        .justify_center()
        .rounded(px(18.))
        .bg(rgb(0x222222))
        .child(glyph(Icon::Video, 38., "#ffffff"))
        .child(
            text(lang::label("摄像头默认关闭", "Camera off by default"))
                .text_size(px(14.))
                .text_color(rgb(0xffffff)),
        )
        .child(
            text(lang::label(
                "本机设备检测须主动选择",
                "Choose a local device check to begin",
            ))
            .text_size(px(13.))
            .text_color(rgb(0xd8d8db)),
        )
}

pub(super) fn edge_notice(view: &MeetingView, english: bool) -> Option<&'static str> {
    if !view.active() {
        return None;
    }
    let room = view.room.as_ref()?;
    if room
        .members
        .iter()
        .any(|m| !m.is_local && matches!(&m.edge, EdgeStatus::Connecting))
    {
        Some(lang::select(
            english,
            "有参会成员正在连接，音视频连通尚未确认。",
            "Some participants are connecting. Audio and video connectivity is not yet confirmed.",
        ))
    } else if room
        .members
        .iter()
        .any(|m| !m.is_local && matches!(&m.edge, EdgeStatus::Failed { .. }))
    {
        Some(lang::select(
            english,
            "有参会成员连接失败，请查看实际连接状态。",
            "Some participant connections failed. Check their actual connection status.",
        ))
    } else {
        None
    }
}

/// Remote capture labels are observations in the local playback projection,
/// not proof of a remote system permission or that another person hears you.
pub(super) fn observed_media(state: DeviceState, english: bool) -> &'static str {
    match state {
        DeviceState::Off => lang::select(english, "未观测到媒体", "No media observed"),
        DeviceState::On => lang::select(english, "已观测到媒体", "Media observed"),
        DeviceState::Starting => lang::select(english, "启动中", "Starting"),
        DeviceState::Stopping => lang::select(english, "停止中", "Stopping"),
        DeviceState::StopUnconfirmed => lang::select(english, "停止未确认", "Stop not confirmed"),
    }
}
