//! New group setup only. Both the real controller and isolated renderer use
//! this exact card; it does not start, accept or modify an ordinary private chat.
use super::super::super::parallel_v2 as v2;
use super::*;
use nsh_base::theme;
use std::collections::BTreeSet;
use surreal_ck_native_identity::group_control as gc;

fn tr(english: crate::lang::Language, zh: &'static str, en: &'static str) -> &'static str {
    if english.get() { en } else { zh }
}
fn status(english: bool, value: v2::MemberStatus) -> &'static str {
    use v2::MemberStatus::*;
    match (english, value) {
        (false, Pending) => "等待加入",
        (true, Pending) => "Waiting to join",
        (false, PendingUnknown) => "未确认在线，仍在等待加入",
        (true, PendingUnknown) => "Not recently seen; invitation pending",
        (false, Unknown) => "状态未确认",
        (true, Unknown) => "Status not confirmed",
        (false, Rejected) => "已拒绝；可另建群重新邀请",
        (true, Rejected) => "Declined; create a new group to invite again",
        (false, Revoked) => "已撤回；可另建群重新邀请",
        (true, Revoked) => "Invitation withdrawn; invite again in a new group",
        (false, Expired) => "邀请已超时；可另建群重新邀请",
        (true, Expired) => "Invitation expired; invite again in a new group",
        (false, Unavailable) => "邀请未能发出；可另建群重新邀请",
        (true, Unavailable) => "Invitation unavailable; invite again in a new group",
        (false, Offline) => "当前席位未连接；可请本人重新加入",
        (true, Offline) => "Not connected; ask them to rejoin",
        (false, Connecting) => "正在连接",
        (true, Connecting) => "Connecting",
        (false, Connected) => "已连接",
        (true, Connected) => "Connected",
        (false, Failed) => "连接未成功；检查网络后重试",
        (true, Failed) => "Could not connect; check network and retry",
        (false, SelfJoined) => "你已加入",
        (true, SelfJoined) => "You joined",
    }
}
pub(super) fn people(state: &IdentityViewState) -> Vec<(String, String)> {
    let mut rows = state
        .directory
        .chat_members
        .iter()
        .filter(|m| !m.pending)
        .filter_map(|m| gc::member_key(&m.id).map(|key| (key.to_owned(), m.name.clone())))
        .collect::<Vec<_>>();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    rows.dedup_by(|a, b| a.0 == b.0);
    rows
}
fn name_of(people: &[(String, String)], member: &str, english: bool) -> String {
    people
        .iter()
        .find(|(id, _)| id == member)
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| {
            if english {
                "Unavailable member"
            } else {
                "成员不可用"
            }
            .into()
        })
}
pub(crate) fn person_for(state: &IdentityViewState, key: &str, english: bool) -> vm::Person {
    let row = state
        .directory
        .chat_members
        .iter()
        .find(|m| gc::member_key(&m.id) == Some(key) && !m.pending);
    vm::Person {
        id: row.map_or_else(|| format!("user:{key}"), |m| m.id.clone()),
        name: row.map_or_else(
            || crate::lang::select(english, "成员不可用", "Unavailable member").into(),
            |m| m.name.clone(),
        ),
        picture: None,
    }
}
pub(crate) fn note(room: &v2::RoomView, english: bool) -> String {
    let connected = room
        .members
        .iter()
        .filter(|m| m.status == v2::MemberStatus::Connected)
        .count();
    if room.waiting_authority {
        return if english {
            "Checking your joined seat; sending is paused until confirmed."
        } else {
            "正在核对你的加入状态，确认前暂不能发送。"
        }
        .into();
    }
    if !room.joined {
        return if english {
            "Not joined now. Local history is retained. Open group settings to rejoin."
        } else {
            "当前未加入，保留本机历史。请打开群聊设置重新加入。"
        }
        .into();
    }
    if room.pending_count >= 8 {
        return if english {"Eight messages are awaiting delivery confirmation. Wait before sending another; nothing is resent automatically."}else{"已有8条消息等待送达确认，请稍后再发送；不会自动重发。"}.into();
    }
    if connected > 0 {
        if english {
            format!(
                "{connected} connected member(s). You can chat while the others are unavailable. Offline members receive nothing."
            )
        } else {
            format!("已连接 {connected} 位成员，可以先和他们聊天。未连接成员不会收到消息。")
        }
    } else if english {
        "Waiting for another member to join and connect.".into()
    } else {
        "等待至少一位其他成员加入并连接。".into()
    }
}
// Real controls with reachable 44px hit areas. The geometry observer is
// enabled only by the existing explicitly isolated Linux preview switch.
pub(crate) fn action(
    _probe: &'static str,
    label: impl Fn() -> &'static str + 'static,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    let disabled = Rc::new(disabled);
    let gate = disabled.clone();
    crate::low_window_probe!(_probe, nsh_base::button())
        .on_press(press)
        .disabled(move || gate())
        .min_h(px(44.))
        .flex_shrink_0()
        .min_w(px(0.))
        .px_3()
        .rounded(px(8.))
        .items_center()
        .justify_center()
        .bg(move || theme().primary)
        .disabled_style(|s| s.bg(theme().muted))
        .child(text(label).text_size(px(14.)).text_color(move || {
            if disabled() {
                theme().muted_foreground
            } else {
                theme().primary_foreground
            }
        }))
}
fn group_field(
    name: Signal<String>,
    placeholder: impl Fn() -> &'static str + Copy + 'static,
) -> impl IntoElement {
    crate::low_window_probe!("group-name", nsh_base::input())
        .value(move || name.get())
        .on_change(move |s: &str| name.set(s.to_owned()))
        .placeholder(placeholder)
        .min_h(px(44.))
        .flex_shrink_0()
        .px_3()
        .border_1()
        .border_color(move || theme().input)
        .rounded(px(8.))
        .bg(move || theme().card)
        .text_color(move || theme().foreground)
        .text_size(px(15.))
}
type Dispatch = Rc<dyn Fn(v2::Request)>;
/// The renderer is agnostic to the transport. Production dispatch is the same
/// authenticated scoped Controller request; isolated fixture records requests.
pub(crate) fn card(
    snapshot: Signal<v2::Snapshot>,
    directory: Signal<IdentityViewState>,
    english: crate::lang::Language,
    selected_room: Signal<Option<String>>,
    blocked: impl Fn() -> bool + Copy + 'static,
    dispatch: Dispatch,
) -> impl IntoElement {
    let name = signal(String::new());
    let selected = signal(BTreeSet::<String>::new());
    #[cfg(all(debug_assertions, target_os = "linux", feature = "desktop"))]
    if std::env::args().any(|arg| arg == "--language-from-host")
        && std::env::args().any(|arg| arg == "--group-control-fixture")
    {
        effect(move || {
            eprintln!(
                "locale-draft:kept={}:selected={}:english={}",
                name.get() == "Fixture locale draft",
                selected.get().len(),
                english.get()
            )
        });
    }
    let create = dispatch.clone();
    let refresh = dispatch.clone();
    let prev = dispatch.clone();
    let next = dispatch.clone();
    let send = dispatch.clone();
    let open_history = dispatch.clone();
    let recover_create = dispatch.clone();
    let abandon_create = dispatch.clone();
    let invite_dispatch = dispatch.clone();
    let local_dispatch = dispatch.clone();
    let can_create = move || {
        let state = snapshot.get();
        let roster = selected.get();
        let label = name.get();
        !blocked()
            && state.availability == v2::Availability::Supported
            && state.pending_create.is_none()
            && !state.pending_local.iter().any(|p| p.created)
            && (1..=80).contains(&label.trim().chars().count())
            && (2..=7).contains(&roster.len())
            && roster.iter().all(|id| state.online.get(id) == Some(&true))
    };
    ui::card().test_id("group-v2-setup")
        .child(view().flex_row().flex_wrap().gap_2().items_center()
            .child(text(move||tr(english,"在线群聊 · 实验功能","Online group chat · Experimental")).font_weight(FontWeight::SEMIBOLD).text_size(px(17.)))
            .child(action("group-language",move||tr(english,"English","中文"),||false,move||english.set(!english.get_untracked()))))
        .child(ui::note(move||tr(english,
            "3–8人（含自己），成员本人确认后自动建立群内连接；只支持在线文字。未连上的成员不会收到消息，其他已连上的成员可以先聊。",
            "3–8 people including you. Each member joins personally and connections are automatic. Online text only; unavailable members receive nothing, and connected members can chat."
        ).into()))
        .child(ui::note(move||{
            let a=snapshot.get().availability;
            match a{
                v2::Availability::Checking=>tr(english,"正在检查工作区是否支持新建群方式…","Checking whether this workspace supports the new group setup…").into(),
                v2::Availability::Unsupported=>tr(english,"此工作区尚未启用新建群方式。返回消息，在连接设置启用多会话后，可按原来的方式建群。","This workspace does not have the new group setup yet. Return to messages and enable multiple conversations in Connection settings to use the existing method.").into(),
                v2::Availability::Failed=>tr(english,"无法确认新建群服务状态，不会自动改用旧方式。请检查连接并刷新。","Could not confirm group setup. We will not silently fall back. Check your connection and refresh.").into(),
                v2::Availability::Supported=>tr(english,"在线表示该成员近期联系过工作区，并不表示已加入或连接到本群。","Recently online does not mean that member has joined or connected to this group.").into(),
            }
        }))
        .child(action("group-refresh",move||tr(english,"刷新群聊状态","Refresh group status"),blocked,move||refresh(v2::Request::Refresh)))
        .child(when(move||snapshot.get().error.is_some(),move||ui::note(move||{
            let s=snapshot.get();
            if let Some(label)=s.issue.and_then(|issue|issue.keychain_label(english.get())) {
                // Retain the confirmed-server/retry-local-only context below.
                return label.into();
            }
            if english.get(){
                match s.issue {
                    Some(v2::Issue::Denied)=>"This group operation was not allowed. Check your workspace and membership.",
                    Some(v2::Issue::ReadOnly)=>"This workspace is read-only. Groups cannot be created, joined or renewed.",
                    Some(v2::Issue::Conflict)=>"The group state changed. Refresh to confirm; we will not repeat the operation automatically.",
                    Some(v2::Issue::RateLimited)=>"Too many group requests. Please wait and try again.",
                    Some(v2::Issue::Uncertain)=>"The operation has not been confirmed. Refresh first; nothing is sent again automatically.",
                    Some(v2::Issue::RoomUnavailable)=>"The group or invitation is no longer available. Rejoin if possible or create a new group.",
                    Some(v2::Issue::CreateUnrecoverable)=>"The previous creation can no longer be recovered, or its seat expired. Explicitly abandon it before creating a new group.",
                    Some(v2::Issue::History)=>"Encrypted local records could not be opened or saved. The original records are retained.",
                    Some(v2::Issue::IdentityChanged)=>"Your workspace member identity changed. Sign out of the connection and try again.",
                    _=>"Group status could not be confirmed. Check your connection and retry.",
                }.into()
            } else{s.error.unwrap_or_default()}
        })))
        .child(when(move||snapshot.get().pending_create.is_some(),move||{
            let recover=recover_create.clone();let abandon=abandon_create.clone();
            view().gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                .child(ui::note(move||{
                    let Some(p)=snapshot.get().pending_create else{return String::new();};
                    let names=p.members.iter().map(|id|name_of(&people(&directory.get()),id,english.get())).collect::<Vec<_>>().join(if english.get(){", "}else{"、"});
                    if english.get(){format!("Previous creation unconfirmed: {} · {}. We will recover only the original request.",p.name,names)}
                    else{format!("上次创建尚未确认：{} · {}。仅核对原来的创建请求。",p.name,names)}
                }))
                .child(action("group-recover-create",move||tr(english,"核对原创建","Recover original creation"),move||blocked()||snapshot.get().availability!=v2::Availability::Supported||!snapshot.get().pending_create.is_some_and(|p|p.recoverable),move||recover(v2::Request::RecoverCreate)))
                .child(ui::note(move||tr(english,"放弃只停止本机核对；如果原群已创建，其他成员可能已收到邀请。不会自动撤回或新建。","Abandoning only stops local recovery. If the original group was created, members may already have invitations. It does not withdraw or create another group.").into()))
                .child(action("group-abandon-create",move||tr(english,"放弃核对","Abandon recovery"),blocked,move||abandon(v2::Request::AbandonCreate)))
        }))
        .child(each(move||snapshot.get().pending_local,|p|p.group.id.clone(),move|pending,_|{
            let recover=local_dispatch.clone();let abandon=local_dispatch.clone();
            view().gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                .child(ui::note(move||{
                    let p=pending.get();
                    match (english.get(),p.created,p.recoverable){
                        (false,true,true)=>format!("群聊“{}”已创建，但本机记录未能打开。",p.group.name),
                        (true,true,true)=>format!("Group “{}” was created, but local records could not be opened.",p.group.name),
                        (false,false,true)=>format!("群聊“{}”已确认加入，但本机记录未能打开。",p.group.name),
                        (true,false,true)=>format!("Joining “{}” was confirmed, but local records could not be opened.",p.group.name),
                        (false,_,false)=>format!("群聊“{}”原操作已获确认，但席位已失效。",p.group.name),
                        (true,_,false)=>format!("The original operation for “{}” was confirmed, but the seat has expired.",p.group.name),
                    }
                }))
                .child(ui::note(move||tr(english,"重试只读取或保存原群的本机记录，不会再次创建、发送邀请或加入。席位失效后不会自动恢复。","Retry opens or saves only this group's local records. It does not create another group, send invitations or join again. Expired seats are not restored automatically.").into()))
                .child(action("group-recover-local",move||tr(english,"重试本机记录","Retry local records"),move||blocked()||!pending.get().recoverable,move||recover(v2::Request::RecoverLocal(pending.get_untracked().group.id))))
                .child(ui::note(move||tr(english,"放弃只停止本机恢复，不会撤销服务器已经确认的操作；席位会按租约失效。","Abandoning stops local recovery only. It does not undo the confirmed server operation; the seat expires.").into()))
                .child(action("group-abandon-local",move||tr(english,"放弃本机恢复","Abandon local recovery"),blocked,move||abandon(v2::Request::AbandonLocal(pending.get_untracked().group.id))))
        }))
        .child(when(move||snapshot.get().availability==v2::Availability::Supported,move||{
            let create=create.clone();let prev=prev.clone();let next=next.clone();
            view().gap_2()
                .child(text(move||tr(english,"新建群聊","Create a group")).font_weight(FontWeight::SEMIBOLD))
                .child(group_field(name, move || tr(english, "群聊名称", "Group name")))
                .child(ui::note(move||if english.get(){format!("Selected {} of 2–7 other members",selected.get().len())}else{format!("已选 {} 位成员（请选择2–7位其他成员）",selected.get().len())}))
                .child(each(move||{
                    let s=snapshot.get(); let local=gc::member_key(&s.local).map(str::to_owned);
                    people(&directory.get()).into_iter().skip(s.page*93).take(93).filter(|(id,_)|Some(id)!=local.as_ref()).collect::<Vec<_>>()
                },|m|m.0.clone(),move|member,_|{
                    let _probe=match member.get_untracked().0.as_str(){"b"=>"group-member-b","c"=>"group-member-c","d"=>"group-member-d","e"=>"group-member-e",_=>"group-member-other"};
                    crate::low_window_probe!(_probe,nsh_base::button())
                        .accessibility_label(move||Some(SharedString::from(member.get().1.clone())))
                        .on_press(move||{
                            let(id,_)=member.get_untracked();
                            if !blocked()&&snapshot.get_untracked().online.get(&id)==Some(&true){
                                selected.update(|set|{if !set.remove(&id)&&set.len()<7{set.insert(id);}});
                            }
                        })
                        .disabled(move||blocked()||snapshot.get().online.get(&member.get().0)!=Some(&true))
                        .min_h(px(44.)).flex_shrink_0().px_3().rounded(px(8.)).justify_center()
                        .bg(move||rgb(if selected.get().contains(&member.get().0){0xffefaa}else{0xf5f6f8}))
                        .child(text(move||{
                            let(id,person)=member.get();
                            let state=snapshot.get();
                            let online=state.online.get(&id)==Some(&true);
                            let mark=if selected.get().contains(&id){"✓"}else{"＋"};
                            let label=if online{tr(english,"近期在线","Recently online")}else{tr(english,"未确认在线","Not recently seen")};
                            format!("{mark} {person} · {label}")
                        }).min_w(px(0.)))
                }))
                .child(view().flex_row().flex_wrap().gap_2()
                    .child(action("group-prev",move||tr(english,"上一页","Previous page"),move||blocked()||snapshot.get().page==0,move||{
                        let page=snapshot.get_untracked().page;
                        if page>0{prev(v2::Request::Page(page-1,selected.get_untracked().into_iter().collect()));}
                    }))
                    .child(text(move||{let s=snapshot.get();format!("{}/{}",s.page+1,s.page_count.max(1))}).self_center())
                    .child(action("group-next",move||tr(english,"下一页","Next page"),move||{let s=snapshot.get();blocked()||s.page+1>=s.page_count},move||{
                        let s=snapshot.get_untracked();
                        if s.page+1<s.page_count{next(v2::Request::Page(s.page+1,selected.get_untracked().into_iter().collect()));}
                    })))
                .child(action("group-clear",move||tr(english,"清空已选","Clear selection"),move||selected.get().is_empty(),move||selected.set(BTreeSet::new())))
                .child(action("group-create",move||tr(english,"创建群聊","Create group"),move||!can_create(),move||{
                    if can_create(){create(v2::Request::Create{name:name.get_untracked().trim().to_owned(),members:selected.get_untracked().into_iter().collect()});}
                }))
        }))
        .child(text(move||tr(english,"收到的群邀请","Group invitations")).font_weight(FontWeight::SEMIBOLD))
        .child(when(move|| {let s=snapshot.get(); s.availability==v2::Availability::Supported&&s.invites.is_empty()},move||ui::note(move||tr(english,
            "当前无待确认的邀请。群邀请有效期2分钟，过期需重新邀请。",
            "No pending invitations. Invitations expire after two minutes and must be sent again."
        ).into())))
        .child(each(move||snapshot.get().invites,|i|i.group.id.clone(),move|invite,_|{
            let join=invite_dispatch.clone();let reject=invite_dispatch.clone();
            view().gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                .child(text(move||invite.get().group.name).font_weight(FontWeight::SEMIBOLD))
                .child(ui::note(move||{
                    let item=invite.get();let entries=people(&directory.get());
                    let creator=name_of(&entries,&item.group.creator,english.get());
                    let members=item.group.roster.iter().map(|m|name_of(&entries,m,english.get())).collect::<Vec<_>>().join(if english.get(){", "}else{"、"});
                    if english.get(){format!("Invited by {creator}. Members: {members}. Join confirms this group only.")}
                    else{format!("{creator} 邀请你。成员：{members}。加入仅确认这个群聊。")}
                }))
                .child(view().flex_row().flex_wrap().gap_2()
                    .child(action("group-join",move||tr(english,"加入群聊","Join group"),blocked,move||join(v2::Request::Join(invite.get_untracked().group.id))))
                    .child(action("group-reject",move||tr(english,"拒绝","Decline"),blocked,move||reject(v2::Request::Reject(invite.get_untracked().group.id)))))
        }))
        .child(text(move||tr(english,"我的群聊","My groups")).font_weight(FontWeight::SEMIBOLD))
        .child(when(move||snapshot.get().history!=v2::LocalHistory::Ready,move|| {
            let open_history=open_history.clone();
            view().gap_1()
                .child(ui::note(move||match snapshot.get().history {
                    v2::LocalHistory::Failed=>tr(english,"本机记录读取失败，原记录保留；可重试。","Local history could not be opened. The originals are retained; you can retry.").into(),
                    _=>tr(english,"查看以前本机保存的群聊，可打开本机加密记录。","Open encrypted local records to see earlier saved groups.").into(),
                }))
                .child(action("group-history",move||tr(english,"读取本机群聊记录","Open local group history"),blocked,move||open_history(v2::Request::OpenHistory)))
        }))
        .child(each(move||snapshot.get().rooms.keys().cloned().collect::<Vec<_>>(),|id|id.clone(),move|cid,_|{
            let info=cid.get_untracked();
            let title=info.clone();let members=info.clone();let room_status=info.clone();
            let leave=send.clone();let rejoin=send.clone();let member_control=send.clone();
            let preference_id=info.clone();let preference_dispatch=send.clone();

            let join_id=info.clone();let leave_id=info;
            let join_gate=join_id.clone();let leave_gate=leave_id.clone();
            view().gap_2().p_3().rounded(px(8.)).bg(rgb(0xf5f6f8))
                .child(text(move||snapshot.get().rooms.get(&title).map(|r|r.meta.name.clone()).unwrap_or_default()).font_weight(FontWeight::SEMIBOLD))
                .child(ui::note(move||snapshot.get().rooms.get(&room_status).map(|r|note(r,english.get())).unwrap_or_default()))
                .child(when(move||{
                    selected_room.get().as_deref()==Some(preference_id.as_str())&&snapshot.get().rooms.get(&preference_id).is_some_and(|room|room.activity.is_some())
                },move||{
                    let id=cid.get_untracked();let pin=id.clone();let mute=id.clone();
                    let pin_label=pin.clone();let mute_label=mute.clone();
                    let pin_gate=pin.clone();let mute_gate=mute.clone();
                    let send_pin=preference_dispatch.clone();let send_mute=preference_dispatch.clone();
                    view().flex_row().flex_wrap().gap_2()
                        .child(action("group-pin",move||{
                            let old=snapshot.get().rooms.get(&pin_label).and_then(|r|r.activity.as_ref()).is_some_and(|a|a.pinned);
                            if old{tr(english,"取消置顶","Unpin group")}else{tr(english,"置顶群聊","Pin group")}
                        },move||blocked()||selected_room.get().as_deref()!=Some(pin_gate.as_str())||snapshot.get().availability!=v2::Availability::Supported||!snapshot.get().rooms.get(&pin_gate).is_some_and(|r|r.joined&&r.activity.is_some()),move||{
                            let s=snapshot.get_untracked();if !blocked()&&s.availability==v2::Availability::Supported&&selected_room.get_untracked().as_deref()==Some(pin.as_str())&&let Some(a)=s.rooms.get(&pin).filter(|r|r.joined).and_then(|r|r.activity.as_ref()){
                                send_pin(v2::Request::Change(pin.clone(),Change::Pin(!a.pinned)));
                            }
                        }))
                        .child(action("group-mute",move||{
                            let old=snapshot.get().rooms.get(&mute_label).and_then(|r|r.activity.as_ref()).is_some_and(|a|a.muted);
                            if old{tr(english,"取消免打扰","Unmute group")}else{tr(english,"免打扰","Mute group")}
                        },move||blocked()||selected_room.get().as_deref()!=Some(mute_gate.as_str())||snapshot.get().availability!=v2::Availability::Supported||!snapshot.get().rooms.get(&mute_gate).is_some_and(|r|r.joined&&r.activity.is_some()),move||{
                            let s=snapshot.get_untracked();if !blocked()&&s.availability==v2::Availability::Supported&&selected_room.get_untracked().as_deref()==Some(mute.as_str())&&let Some(a)=s.rooms.get(&mute).filter(|r|r.joined).and_then(|r|r.activity.as_ref()){
                                send_mute(v2::Request::Change(mute.clone(),Change::Mute(!a.muted)));
                            }
                        }))
                }))
                .child(each(move||snapshot.get().rooms.get(&members).map(|r|r.members.clone()).unwrap_or_default(),|m|m.member.clone(),move|member,_|{
                    let revoke=member_control.clone();let retry=member_control.clone();let wait=member_control.clone();
                    let room_id=cid.get_untracked();let retry_id=room_id.clone();let wait_id=room_id.clone();
                    view().gap_1()
                        .child(ui::note(move||{
                            let m=member.get();let label=name_of(&people(&directory.get()),&m.member,english.get());
                            format!("{label} · {}",status(english.get(),m.status))
                        }))
                        .child(when(move||member.get().revoke,move||{
                            let revoke=revoke.clone();let room_id=room_id.clone();
                            action("group-revoke",move||tr(english,"移除等待（撤回邀请）","Stop waiting (withdraw invite)"),blocked,move||revoke(v2::Request::Revoke(room_id.clone(),member.get_untracked().member)))
                        }))
                        .child(when(move||member.get().retry,move||{
                            let retry=retry.clone();let room_id=retry_id.clone();
                            action("group-retry",move||tr(english,"重试连接","Retry connection"),blocked,move||retry(v2::Request::RetryLink(room_id.clone(),member.get_untracked().member)))
                        }))
                        .child(when(move||member.get().wait_retry,move||{
                            let wait=wait.clone();let room_id=wait_id.clone();
                            view().gap_1().child(ui::note(move||tr(english,"请对方重试；本机仅等待新连接。","Ask this member to retry; your device only waits for the new connection.").into()))
                                .child(action("group-wait",move||tr(english,"等待对方重试","Wait for their retry"),blocked,move||wait(v2::Request::WaitRetry(room_id.clone(),member.get_untracked().member))))
                        }))
                }))
                .child(when(move||snapshot.get().rooms.get(&join_gate).is_some_and(|r|r.rejoin),move||{
                    let rejoin=rejoin.clone();let id=join_id.clone();
                    action("group-rejoin",move||tr(english,"重新加入","Rejoin"),blocked,move||rejoin(v2::Request::Rejoin(id.clone())))
                }))
                .child(when(move||snapshot.get().rooms.get(&leave_gate).is_some_and(|r|r.joined),move||{
                    let leave=leave.clone();let id=leave_id.clone();
                    action("group-leave",move||tr(english,"退出群聊（保留本机历史）","Leave group (keep local history)"),blocked,move||leave(v2::Request::Leave(id.clone())))
                }))
        }))
}

#[cfg(test)]
mod locale_tests {
    use super::*;
    use nsh_engine::{EngineConfig, Root};
    use nsh_testing::Headless;

    #[component]
    fn GroupLocaleWitness() -> impl IntoElement {
        crate::lang::install();
        let lang = crate::lang::current();
        let mut directory = IdentityViewState::new(true);
        directory.directory.chat_members =
            [("a", "Me"), ("b", "文件"), ("c", "会议"), ("d", "设置")]
                .into_iter()
                .map(|(id, name)| MemberChoice {
                    id: format!("user:{id}"),
                    name: name.into(),
                    pending: false,
                })
                .collect();
        let snapshot = signal(v2::Snapshot {
            availability: v2::Availability::Supported,
            local: "user:a".into(),
            online: BTreeMap::from([("b".into(), true), ("c".into(), true), ("d".into(), false)]),
            page_count: 1,
            ..v2::Snapshot::default()
        });
        let witness = signal(String::from("no request"));
        view()
            .flex_1()
            .child(
                view()
                    .flex_row()
                    .child(crate::shell::rail(|| "消息", |_| {}, || 0, view()))
                    .child(scroll().flex_1().child(card(
                        snapshot,
                        signal(directory),
                        lang,
                        signal(None),
                        || false,
                        Rc::new(move |request| {
                            match request {
                                v2::Request::Create { name, members } => witness.set(format!(
                                    "synthetic request: {name}|{}",
                                    members.join(",")
                                )),
                                _ => panic!("unexpected actor request"),
                            }
                        }),
                    ))),
            )
            .child(text(move || witness.get()))
    }

    #[test]
    fn english_host_group_and_shared_navigation_keep_original_names_and_draft() -> Result<(), String>
    {
        let mut config = EngineConfig::new(Root::of::<GroupLocaleWitness>());
        let locale = nsh_core::platform::Locale::parse("en-US").unwrap();
        config.environment.locale = locale;
        config.pinned.locale = Some(locale);
        let mut app = Headless::start(config).map_err(|e| e.to_string())?;
        app.set_viewport(Size::new(px(1180.), px(900.)))?;
        app.wait_for("Online group chat · Experimental")?;
        app.wait_for("role:button[Messages]")?;
        app.wait_for("Group name")?;
        // These are member names equal to fixed translated UI labels.
        app.wait_for("role:button[文件]")?;
        app.wait_for("role:button[会议]")?;
        assert!(!app.screen().enabled("role:button[设置]")?);
        app.type_text("text:Group name", "Fixture locale draft")?;
        app.press("role:button[文件]")?;
        app.press("role:button[会议]")?;
        app.wait_for("Selected 2 of 2–7 other members")?;
        app.wait_for("text:no request")?;
        app.press("中文")?;
        app.wait_for("在线群聊 · 实验功能")?;
        app.wait_for("role:button[消息]")?;
        app.wait_for("已选 2 位成员（请选择2–7位其他成员）")?;
        app.wait_for("text:no request")?;
        app.press("English")?;
        app.wait_for("Online group chat · Experimental")?;
        app.wait_for("role:button[Messages]")?;
        app.wait_for("Selected 2 of 2–7 other members")?;
        app.press("Create group")?;
        app.wait_for("text:synthetic request: Fixture locale draft|b,c")?;
        Ok(())
    }
}
