from pathlib import Path
import subprocess as sp
src=Path("native-client/src/collaboration/history")
acl=(src.parent/"history.rs").read_text(encoding="utf-8").split('powershell(r#"')[1].split('"#')[0]
v=(src/"vault.rs").read_text(encoding="utf-8")
dp=v.split('let out = powershell(')[1].split('r#"')[1].split('"#')[0]
cmd=v[v.index('pub(super) fn powershell'):v.index('#[cfg(target_os = "windows")]',v.index('pub(super) fn powershell'))]
cmd=cmd.replace('pub(super) fn','fn')
for kind in ["windows","console"]:
    source='#![windows_subsystem="'+kind+'"]\n'+cmd+r'''
fn main(){
    let mut path=std::env::temp_dir().join(format!("test{}",std::process::id()));
    let mut log=String::new();
    for n in 0..3 {
        path.push("test");
        std::fs::create_dir_all(&path).unwrap();
        let p=powershell(r#"ACL"#).env("JJ_HISTORY",&path).output().unwrap();
        log+=&format!("acl {} {:?} {}\n",n,p.status.code(),String::from_utf8_lossy(&p.stderr).chars().take(200).collect::<String>());
    }
    let p=powershell(r#"DP"#).env("JJ_WRAPPED","").output().unwrap();
    log+=&format!("protected {:?} size {}\n",p.status.code(),p.stdout.len());
    std::fs::write("result.txt",log).unwrap();
}
'''.replace("ACL",acl).replace("DP",dp)
    Path("check.rs").write_text(source)
    sp.run(["rustc","check.rs","-O"],check=True)
    sp.run([".\\check.exe"],stdout=sp.DEVNULL,stderr=sp.DEVNULL,check=True)
    print(kind,Path("result.txt").read_text(encoding="utf-8"))
