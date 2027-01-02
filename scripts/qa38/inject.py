"""Only applied in the disposable diagnostic source tree, never to release builds."""
from pathlib import Path
import sys
src=Path(sys.argv[1])/'native-client/src'
def patch(file, pairs):
    p=src/file
    s=p.read_text(encoding='utf-8')
    for old,new in pairs:
        assert s.count(old)==1,old
        s=s.replace(old,new)
    p.write_text(s,encoding='utf-8')
def log(label):
    return 'if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 '+label+'");}\n'
patch('identity_ui.rs',[
('    let cleanup_commands = commands.clone();','    enterprise_chat::qa_start(state,commands.clone(),group_ui);\n    let cleanup_commands = commands.clone();'),
('let browser = next.apply(id, event);','let browser = next.apply(id, event);\n enterprise_chat::qa_watch(&next);'),
('self.directory = view;',log('signed')+'self.directory = view;'),
('mod enterprise_chat {','mod enterprise_chat {\n'+Path(__file__).with_name('probe.rs').read_text(encoding='utf-8')),
('let mut inbox = Signaling::new(db_connection);','if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 listener {}",qa_slug(&slug));}\nlet mut inbox = Signaling::new(db_connection);'),
('let restored=tokio::select!{',log('transport_ready')+'let restored=tokio::select!{'),
('Ok(rows)=>rows,','Ok(rows)=>{'+log('restore_ok')+'rows},'),
('Err(e)=>break history::restore_error(&e),','Err(e)=>{'+log('restore_failed')+'break history::restore_error(&e)},'),
('invitations = rows.into_iter().map(|row| Invitation {','if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 inbox {}",rows.len());}\ninvitations = rows.into_iter().map(|row| Invitation {'),
])
with (src/'identity_ui/enterprise_chat/message_screen/group_screen.rs').open('a',encoding='utf-8') as f:
    f.write('\n'+Path(__file__).with_name('group.rs').read_text(encoding='utf-8'))

if len(sys.argv)>2:
    platform=sys.argv[2]
    assert platform in ('macos','windows')
    # The broker receives only the normal browser launch URL. All three clients
    # retain the real callback, workspace and keychain paths under test.
    patch('identity_ui.rs',[('let opened = open_url(url).await;', '''let opened = if let Some(path)=std::env::var_os("JIJI_BROWSER_REQUEST"){
        let file=std::path::PathBuf::from(path);
        let temp=file.with_extension("pending");
        std::fs::write(&temp,url.as_bytes()).and_then(|_|std::fs::rename(&temp,&file)).is_ok()
    }else{open_url(url).await};''')])
    if platform=='macos':
        original='std::env::var_os("HOME")\n            .map(|p| {\n                PathBuf::from(p).join("Library/Application Support/top.maplayer.collaboration")'
    else:
        original='std::env::var_os("LOCALAPPDATA")'
        patch('main.rs',[('#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]','')])
    patch('startup.rs',[(original,original.replace('"HOME"','"JIJI_DATA"').replace('"LOCALAPPDATA"','"JIJI_DATA"'))])

patch('identity_ui/enterprise_chat/parallel_v2.rs', [
('room.clock = Some(clock);', """eprintln!("QA38 leases {} {}",
    view.seat(&self.actor).unwrap().lease_expires_unix.saturating_sub(snapshot.server_unix),
    view.joined.iter().filter(|s|s.member!=self.actor).map(|s|s.lease_expires_unix.saturating_sub(snapshot.server_unix)).min().unwrap_or(0));
    room.clock = Some(clock);"""),
('for p in stale {','if !stale.is_empty(){eprintln!("QA38 stale_edges {}",stale.len());} for p in stale {'),
])

patch('identity_ui/enterprise_chat/parallel_v2.rs', [
('async fn close(&mut self) -> bool {','async fn close(&mut self) -> bool { if self.phase==Phase::Connected { eprintln!("QA38 link_closed"); }'),
('fn advise(&mut self, error: gc::Error) {','fn advise(&mut self, error: gc::Error) { eprintln!("QA38 fault {error:?}");'),
])
identity=src.parent.parent/'native-identity/src/group_control.rs'
source=identity.read_text(encoding='utf-8')
anchor='validate_sync(&mut value, self.database(), self.actor(), members, rooms)?;'
assert source.count(anchor)==1
identity.write_text(source.replace(anchor,'''if value.groups.iter().any(|g| matches!(g,GroupStatus::View(v) if v.joined.iter().any(|s|s.lease_expires_unix==value.server_unix))) || value.invites.iter().any(|i|i.expires_unix==value.server_unix){eprintln!("QA38 same_second");}
        '''+anchor),encoding='utf-8')

patch('identity_ui/enterprise_chat/parallel_v2.rs', [
('room.clock = Some(clock);','eprintln!("QA38 seats {}",view.joined.len()); room.clock = Some(clock);'),
('self.record_grant(v, proof, deadline, false).await?,','{eprintln!("QA38 joined"); self.record_grant(v, proof, deadline, false).await?},'),
('self.tasks.spawn(gather(ticket, transport, stun, None));','eprintln!("QA38 offering"); self.tasks.spawn(gather(ticket, transport, stun, None));'),
('self.tasks.spawn(gather(ticket, route, stun, Some(offer)));','eprintln!("QA38 answering"); self.tasks.spawn(gather(ticket, route, stun, Some(offer)));'),
('let result = connection.post(&room.meta.group.id, proof, post).await;', 'let result = connection.post(&room.meta.group.id, proof, post).await; if result.is_ok(){eprintln!("QA38 posted");}'),
('edge.phase = Phase::Connected;', 'edge.phase = Phase::Connected; eprintln!("QA38 connected");'),
('let done = p', 'eprintln!("QA38 receipt"); let done = p'),
('room.poll_failed(error).await;', 'eprintln!("QA38 poll_error {error:?}"); room.poll_failed(error).await;'),
('Err(gc::Error::Conflict) => {','Err(gc::Error::Conflict) => {eprintln!("QA38 sync_conflict");'),
])
