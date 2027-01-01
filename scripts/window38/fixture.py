from pathlib import Path
r=Path("native-client/src")
p=r/'lib.rs'
s=p.read_text()
a=s.index('#[cfg(manual_update_preview)]\n#[component]\npub fn App')
p.write_text(s[:a]+'''#[component]
pub fn App() -> impl IntoElement {
    apply_theme();
    identity_ui::probe()
}
'''+s[s.index('fn apply_theme()',a):])
p=r/'identity_ui.rs'
s=p.read_text()
a=s.index('let chat_panel = view()',s.index('// Keep the existing file surface'))
panel=s[a:s.index('    IdentityPanels {',a)].replace('files.view()', 'file_view')
s=s.replace('    mod message_screen;', '    pub(super) mod message_screen;')
p.write_text(s+'''
pub(crate) fn probe() -> impl IntoElement {
    let case=std::env::args().nth(1).unwrap();
    let account_open=signal(case=="account");
    let state=signal(enterprise_chat::message_screen::fixture());
    let (commands, _)=async_channel::unbounded();
    let account=account_content(state,true,(commands.clone(),commands.clone(),commands.clone()),signal(None),crate::enterprise_file_tools::FileTools::new());
    let controls=enterprise_chat::local_clear::controls(state,account_open,commands.clone(),||{});
    let account=crate::render_account_panel(account.child(controls.body).into_element(),controls.footer,||false,account_open);
    let chat_panel=enterprise_chat::formal_panel_with_index(state,commands,account_open,||true,||true,|_|{},||{});
    let mut file_view=view();
    if case!="group" {
        file_view=file_view.child(text("企业文件 · 实验功能；文件发送和接收都需要明确确认。")).child(crate::file_ui::Files::new().panel(async_channel::unbounded().0,signal(true)));
    }
    '''+panel+'''
    view().flex_1().bg(rgb(0xffffff)).child(view().h(px(50.)).child(text("合成窗口测试 · 无网络"))).child(chat_panel).child(account)
}
''')
p=r/'identity_ui/enterprise_chat/message_screen.rs'
s=p.read_text()
a=s.index('fn fixture() -> IdentityViewState')
s=s[:s.rindex('#[cfg',0,a)]+'pub(in crate::identity_ui) '+s[a:]
s=s.replace('title: other.name.clone(),','title: if std::env::args().nth(1).unwrap()=="group" {"在线群聊 · 合成项目通知讨论会第一组与第二组跨工作区特别长群聊名称测试".into()} else {"long-workspace-name-12345678901234567890@example.invalid".into()},',1)
for t,v in [('kind: vm::ConversationKind::Direct,','kind: if GROUP {vm::ConversationKind::Group} else {vm::ConversationKind::Direct},'),('text_only: false,','text_only: GROUP,'),('member_count: Some(2),','member_count: Some(if GROUP {3} else {2}),')]:
 s=s.replace(t,v.replace('GROUP','std::env::args().nth(1).unwrap()=="group"'),1)
p.write_text(s)
p=r/'collaboration_message/mod.rs'
s=p.read_text().replace('if let Some(tool) = tool {','std::fs::write("clicked.txt",name).unwrap(); if let Some(tool) = tool {',1).replace('move || settings(Intent::OpenTool(Tool::Settings))','move || {std::fs::write("clicked.txt","设置").unwrap(); settings(Intent::OpenTool(Tool::Settings))}',1)
p.write_text(s)
