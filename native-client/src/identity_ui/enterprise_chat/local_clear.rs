use super::*;

#[derive(Clone, PartialEq, Eq)]
struct Confirmation {
    epoch: u64,
    generation: u64,
    workspace: String,
    conversation: Option<ConversationId>,
}

impl Confirmation {
    fn current(s: &IdentityViewState, account: bool) -> Option<Self> {
        if !s.signed_in
            || s.phase != Phase::Ready
            || !s.directory.can_chat
            || s.chat.busy
            || !matches!(
                s.chat.phase,
                ChatPhase::Off | ChatPhase::Listening | ChatPhase::Connected
            )
        {
            return None;
        }
        Some(Self {
            epoch: s.epoch,
            generation: s.chat.generation,
            workspace: s.directory.selected_slug.clone()?,
            conversation: if account {
                None
            } else {
                Some(s.chat.conversation_id()?.clone())
            },
        })
    }

    fn target(&self, s: &IdentityViewState) -> Option<history::ClearTarget> {
        if Self::current(s, self.conversation.is_none()).as_ref() != Some(self) {
            return None;
        }
        match self.conversation {
            None => Some(history::ClearTarget::Account),
            Some(_) => s.chat.clear_conversation_target(),
        }
    }
}

pub(in crate::identity_ui) struct Controls {
    pub(in crate::identity_ui) body: AnyElement,
    pub(in crate::identity_ui) footer: AnyElement,
}

pub(in crate::identity_ui) fn controls(
    state: Signal<IdentityViewState>,
    open: Signal<bool>,
    commands: async_channel::Sender<Command>,
    stop_tools: impl Fn() + Copy + 'static,
) -> Controls {
    let pending = signal(None::<Confirmation>);
    effect(move || {
        let visible = open.get();
        let current = state.get();
        if let Some(c) = pending.get()
            && (!visible || c.target(&current).is_none())
        {
            pending.set(None);
        }
    });
    let authorized = move || state.get().signed_in && state.get().directory.can_chat;
    let body = when(authorized, move || {
        view()
            .gap_2()
            .child(ui::note(move || {
                crate::lang::display_status(crate::lang::english(), &state.get().chat.status)
            }))
            .child(when(
                move || pending.get().is_none(),
                move || {
                    view()
                        .gap_2()
                        .child(ui::secondary(
                            "清除当前私聊记录",
                            move || Confirmation::current(&state.get(), false).is_none(),
                            move || {
                                pending.set(Confirmation::current(&state.get_untracked(), false))
                            },
                        ))
                        .child(ui::secondary(
                            "清除当前账号全部本机记录",
                            move || Confirmation::current(&state.get(), true).is_none(),
                            move || {
                                pending.set(Confirmation::current(&state.get_untracked(), true))
                            },
                        ))
                },
            ))
    });
    // The second-confirmation warning and both real controls are laid out by
    // the account panel outside its scrolling content. This shares the exact
    // pending authority above; there is no alternate clearing action.
    let footer = when(
        move || authorized() && pending.get().is_some(),
        move || {
            let commands = commands.clone();
            view().flex_shrink_0().w_full().p_3().gap_2()
            .border_t_1().border_color(move || nsh_base::theme().border)
            .bg(move || nsh_base::theme().background)
            .child(ui::note(move || {
                let scope = if pending.get().is_some_and(|c| c.conversation.is_none()) { "当前账号在本机所有工作区" } else { "当前私聊在本机" };
                if crate::lang::english(){ format!("Disconnect chat and permanently clear chat and file transfer records for {}. This cannot be undone; other accounts and separately saved files are unaffected.",crate::lang::known(scope)) }else{format!("将断开聊天并永久清除{scope}的聊天和文件收发记录。无法撤销，其他账号和已另存的文件不受影响。")}
            }))
            .child(view().flex_row().gap_2()
                .child(ui::fixed_secondary("取消", || false, move || pending.set(None)))
                .child(ui::fixed_secondary("确认永久清除", move || !open.get() || pending.get().and_then(|c| c.target(&state.get())).is_none(), move || {
                    let request = pending.get_untracked();
                    pending.set(None);
                    if open.get_untracked() && let Some(target) = request.and_then(|c| c.target(&state.get_untracked())) {
                        stop_tools();
                        send_action(state, &commands, Action::ClearLocal(target));
                    }
                })))
        },
    );
    Controls {
        body: body.into_element(),
        footer: footer.into_element(),
    }
}

#[cfg(test)]
#[test]
fn confirmation_expires_on_identity_workspace_or_connection_change() {
    let mut state = IdentityViewState::new(true);
    state.signed_in = true;
    state.phase = Phase::Ready;
    state.directory.selected_slug = Some("first".into());
    state.directory.can_chat = true;
    assert!(Confirmation::current(&state, false).is_none());
    let request = Confirmation::current(&state, true).unwrap();
    assert!(matches!(
        request.target(&state),
        Some(history::ClearTarget::Account)
    ));
    for change in 0..6 {
        let mut changed = state.clone();
        match change {
            0 => changed.epoch += 1,
            1 => changed.directory.selected_slug = Some("second".into()),
            2 => changed.chat.generation += 1,
            3 => changed.phase = Phase::Switch,
            4 => changed.phase = Phase::Login,
            _ => changed.signed_in = false,
        }
        assert!(request.target(&changed).is_none());
    }
}
