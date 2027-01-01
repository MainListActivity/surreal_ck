"""Only applied in the disposable diagnostic source tree, never to release builds."""
from pathlib import Path
import sys
src=Path(sys.argv[1])/'native-client/src'
def patch(file, pairs):
    p=src/file
    s=p.read_text()
    for old,new in pairs:
        assert s.count(old)==1,old
        s=s.replace(old,new)
    p.write_text(s)
def log(label):
    return 'if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 '+label+'");}\n'
patch('identity_ui.rs',[
('    let cleanup_commands = commands.clone();','    enterprise_chat::qa_start(state,commands.clone());\n    let cleanup_commands = commands.clone();'),
('let browser = next.apply(id, event);','let browser = next.apply(id, event);\n enterprise_chat::qa_watch(&next);'),
('self.directory = view;',log('signed')+'self.directory = view;'),
('mod enterprise_chat {','mod enterprise_chat {\n'+Path(__file__).with_name('probe.rs').read_text()),
('let mut inbox = Signaling::new(db_connection);','if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 listener {}",qa_slug(&slug));}\nlet mut inbox = Signaling::new(db_connection);'),
('let restored=tokio::select!{',log('transport_ready')+'let restored=tokio::select!{'),
('Ok(rows)=>rows,','Ok(rows)=>{'+log('restore_ok')+'rows},'),
('Err(e)=>break history::restore_error(&e),','Err(e)=>{'+log('restore_failed')+'break history::restore_error(&e)},'),
('invitations = rows.into_iter().map(|row| Invitation {','if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 inbox {}",rows.len());}\ninvitations = rows.into_iter().map(|row| Invitation {'),
])
patch('collaboration/history/vault.rs',[
('let _ = send.send(access(reference.as_deref()));',log('key_begin')+'let value=access(reference.as_deref()); if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 key_end {}",value.is_ok());} let _=send.send(value);'),
('let (secret, _) = platform(Some(&reference)).map_err(platform_error)?;',log('key_begin')+'let result=platform(Some(&reference)); if std::env::var_os("JIJI_QA38").is_some(){eprintln!("QA38 key_end {}",result.is_ok());} let (secret,_)=result.map_err(platform_error)?;')
])
