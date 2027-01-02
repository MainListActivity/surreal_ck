//! Reusable NSH card. The parent owns transport; this module never opens a socket,
//! invents delivery or accepts any invitation without a physical action.
use super::state::*;
use nsh_base::theme;
use nsh_core::prelude::*;
use std::rc::Rc;

fn tr(en: bool, zh: &'static str, english: &'static str) -> &'static str {
    if en { english } else { zh }
}

pub(crate) fn copy(n: Notice, en: bool) -> &'static str {
    use Notice::*;
    let (zh, english) = match n {
        Unknown => (
            "还不能确认邀请状态。请检查连接，再刷新。",
            "Invitation status is unknown. Check your connection, then refresh.",
        ),
        Legacy => (
            "此工作区不支持在同一个群里再次邀请。可另建新群邀请。",
            "This workspace cannot invite someone again to the same group. Create a new group to invite them.",
        ),
        ReadOnly => (
            "工作区为只读，不能更改邀请。",
            "This workspace is read-only. Invitations cannot be changed.",
        ),
        Absent => (
            "目前没有可处理的邀请。",
            "There is no current invitation to answer.",
        ),
        Pending => (
            "邀请仍有效，等待对方加入。不确定对方是否看到了邀请。",
            "The invitation is active. They have not joined, and we cannot tell whether they have seen it.",
        ),
        Expired => (
            "邀请已过期，不表示对方拒绝了。",
            "The invitation expired. That does not mean they declined.",
        ),
        Declined => (
            "对方已拒绝加入这个群。",
            "They declined to join this group.",
        ),
        Withdrawn => ("这次邀请已撤回。", "This invitation was withdrawn."),
        Unavailable => (
            "上次邀请未能发出。可以在本群再次邀请。",
            "The last invitation could not be sent. You can invite them again to this group.",
        ),
        Accepted => (
            "已经加入，不需要再次邀请。",
            "Already joined. No new invitation is needed.",
        ),
        Incoming => (
            "邀请从发出起两分钟内有效。只有你点“加入群聊”才会加入。",
            "The invitation expires two minutes after it was sent. You only join if you choose Join group.",
        ),
        IncomingExpired => (
            "这次邀请已过期。你可以请创建者再次邀请。",
            "This invitation expired. You can ask the creator to invite you again.",
        ),
        DeclineWait => (
            "对方已拒绝。上次邀请的等待期还没结束，请稍后再看。",
            "They declined. It is too soon to invite them again. Check back later.",
        ),
        WithdrawWait => (
            "邀请已撤回。上次邀请的等待期还没结束，请稍后再看。",
            "The invitation was withdrawn. It is too soon to invite them again. Check back later.",
        ),
        AskAgain => (
            "对方曾拒绝加入这个群。仍要再次邀请吗？",
            "They previously declined to join this group. Invite them again?",
        ),
        Working => (
            "正在提交，暂时不用再点。",
            "Submitting. There is no need to click again.",
        ),
        Recorded => (
            "服务器已受理。请刷新核对结果；这不是对方已读或加入的回执。",
            "The request was accepted. Refresh to check the result. This does not confirm that anyone saw an invitation or joined.",
        ),
        Uncertain => (
            "结果尚未确认。请刷新核对；不会自动重发。",
            "The result is unknown. Refresh to check. Nothing will be sent again automatically.",
        ),
        RateLimited => (
            "邀请太频繁，请稍后再试。现在无法确定何时可以再邀请。",
            "Too many invitations. Try again later. The exact wait is not known.",
        ),
        Conflict => (
            "邀请已发生变化。请刷新后再决定。",
            "The invitation changed. Refresh before taking another action.",
        ),
        Failed => (
            "这次操作未能完成。请刷新查看对方当前的状态。",
            "The request could not be completed. Refresh to check the current status.",
        ),
        Denied => (
            "当前不能更改邀请。请刷新并检查你是否有权限。",
            "You cannot change this invitation right now. Refresh and check your access.",
        ),
        RejectionAckRequired => (
            "对方曾拒绝本群邀请。请刷新并重新明确确认后再邀请。",
            "They previously declined. Refresh and explicitly confirm before inviting again.",
        ),
    };
    tr(en, zh, english)
}

fn button(_tag: &'static str, label: &'static str, press: impl Fn() + 'static) -> impl IntoElement {
    crate::low_window_probe!(_tag, nsh_base::button())
        .on_press(press)
        .min_h(px(44.))
        .min_w(px(0.))
        .flex_shrink_0()
        .px_3()
        .rounded(px(8.))
        .items_center()
        .justify_center()
        .bg(move || theme().primary)
        .child(
            text(label)
                .text_size(px(15.))
                .text_color(move || theme().primary_foreground),
        )
}
fn control(action: Action, en: bool) -> (&'static str, &'static str) {
    match action {
        Action::Invite => (
            "reinvite-invite",
            tr(en, "在本群再次邀请", "Invite again to this group"),
        ),
        Action::Join => ("reinvite-join", tr(en, "加入群聊", "Join group")),
        Action::Decline => ("reinvite-decline", tr(en, "拒绝邀请", "Decline invitation")),
        Action::Withdraw => (
            "reinvite-withdraw",
            tr(en, "撤回本次邀请", "Withdraw invitation"),
        ),
    }
}
fn change(
    panel: Signal<Panel>,
    f: impl FnOnce(&mut Panel) -> Option<Intent>,
    dispatch: &dyn Fn(Intent),
) {
    let mut value = panel.get_untracked();
    let intent = f(&mut value);
    panel.set(value);
    if let Some(intent) = intent {
        dispatch(intent);
    }
}

pub(crate) fn card(
    panel: Signal<Panel>,
    server_now: Signal<u64>,
    en: bool,
    dispatch: Rc<dyn Fn(Intent)>,
    refresh: impl Fn() + Copy + 'static,
    blocked: impl Fn() -> bool + Copy + 'static,
) -> impl IntoElement {
    let send = dispatch.clone();
    let current = panel.get_untracked();
    let scope = current.scope();
    let target = scope
        .roster
        .iter()
        .find(|(id, _)| id == &scope.target)
        .map(|(_, n)| n.clone())
        .unwrap_or_else(|| tr(en, "成员", "Member").into());
    crate::ui::card()
        .min_w(px(0.))
        .child(
            text(target)
                .font_weight(FontWeight::SEMIBOLD)
                .text_size(px(18.)),
        )
        .child(
            crate::low_window_probe!(
                "reinvite-note",
                text(move || copy(panel.get().notice(server_now.get()), en))
            )
            .text_size(px(15.))
            .text_color(move || theme().foreground),
        )
        .child(each(
            move || panel.get().choices(server_now.get()),
            Clone::clone,
            move |item, _| {
                // Capture what was rendered, not the next generation at click time.
                let shown = item.get_untracked();
                let (tag, label) = control(shown.action, en);
                let send = send.clone();
                button(tag, label, move || {
                    if blocked() {
                        return;
                    }
                    change(
                        panel,
                        |p| p.click(&shown, server_now.get_untracked()),
                        &*send,
                    )
                })
            },
        ))
        .child(each(
            move || panel.get().question().into_iter().collect::<Vec<_>>(),
            Clone::clone,
            move |item, _| {
                let shown = item.get_untracked();
                let cancel = shown.clone();
                let send = dispatch.clone();
                view()
                    .gap_2()
                    .child(button(
                        "reinvite-cancel",
                        tr(en, "取消", "Cancel"),
                        move || {
                            change(
                                panel,
                                |p| p.answer(&cancel, false, server_now.get_untracked()),
                                &|_| unreachable!(),
                            )
                        },
                    ))
                    .child(button(
                        "reinvite-confirm",
                        tr(en, "仍然邀请", "Invite anyway"),
                        move || {
                            if blocked() {
                                return;
                            }
                            change(
                                panel,
                                |p| p.answer(&shown, true, server_now.get_untracked()),
                                &*send,
                            )
                        },
                    ))
            },
        ))
        .child(button(
            "reinvite-refresh",
            tr(en, "刷新邀请状态", "Refresh invitation status"),
            move || {
                if !blocked() {
                    refresh();
                }
            },
        ))
}
