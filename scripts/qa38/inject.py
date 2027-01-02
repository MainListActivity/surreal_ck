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
# Only the disposable Mac probe sends its normal browser request to a
# private FIFO. No callback handling, token exchange or scope changes here.
if len(sys.argv)>2 and sys.argv[2]=='macos':
    patch('identity_ui.rs',[('let opened = open_url(url).await;', '''let opened = if let Some(pipe)=std::env::var_os("JIJI_QA_PIPE"){
        std::fs::write(pipe,url.as_bytes()).is_ok()
    }else{open_url(url).await};''')])
    patch('collaboration/history/vault.rs',[
        ('.map_err(|_| platform_error(io::ErrorKind::TimedOut.into()))?', '.map_err(|_| {'+log('key_timeout')+'platform_error(io::ErrorKind::TimedOut.into())})?'),
        ('get_generic_password(SERVICE, &id).map_err(failure)?', 'get_generic_password(SERVICE, &id).map_err(|e|{eprintln!("QA38 os_status {}",e.code()); failure(e)})?')
    ])

    # Isolate the two archives without hiding the runner's login keychain.
    original = 'std::env::var_os("HOME")\n            .map(|p| {\n                PathBuf::from(p).join("Library/Application Support/top.maplayer.collaboration")'
    patch('startup.rs', [(original, original.replace('"HOME"', '"JIJI_QA_DATA_HOME"'))])

    if Path(sys.argv[1]).name == 'candidate':
        patch('identity_ui.rs',[('eprintln!("QA38 started");','crate::collaboration::history::set_keychain_locale("zh-CN"); eprintln!("QA38 started");')])
