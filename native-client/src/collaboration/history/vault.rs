//! Persist only a platform reference or an OS-wrapped key. No plaintext fallback.
use super::invalid;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use std::{fs, io, path::Path};
use zeroize::Zeroizing;

pub(super) fn unavailable() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "系统密钥库不可用或本机聊天密钥丢失，请解锁密钥库或恢复密钥。原记录已保留，无法恢复时可清除本机记录。",
    )
}

#[cfg(target_os = "linux")]
const TOOL: &str = "/usr/bin/secret-tool";

#[cfg(target_os = "linux")]
#[derive(Debug)]
enum LinuxKeyringError {
    ToolMissing,
    Locked,
    ServiceDown,
    Unavailable,
}

#[cfg(target_os = "linux")]
impl std::fmt::Display for LinuxKeyringError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::ToolMissing => "未找到 /usr/bin/secret-tool。请安装 libsecret-tools（Ubuntu/Debian）和系统密钥环，解锁后重新连接。原记录已保留。",
            Self::ServiceDown => "系统密钥环服务（Secret Service）不可用。请在桌面会话中启动密钥环服务后重新连接。原记录已保留。",
            Self::Locked => "系统密钥环已锁定。请在密码和密钥管理器中解锁默认密钥环后重新连接。原记录已保留。",
            Self::Unavailable => "无法访问聊天密钥。请检查 Secret Service、解锁密钥环或恢复原密钥，再重新连接。原记录已保留。"
        })
    }
}
#[cfg(target_os = "linux")]
impl std::error::Error for LinuxKeyringError {}

#[cfg(target_os = "linux")]
fn platform_error(error: io::Error) -> io::Error {
    if error.get_ref().is_some_and(|e| e.is::<LinuxKeyringError>()) {
        return error;
    }
    let reason = match error.kind() {
        io::ErrorKind::NotFound => LinuxKeyringError::ToolMissing,
        _ => LinuxKeyringError::Unavailable,
    };
    io::Error::new(io::ErrorKind::PermissionDenied, reason)
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeychainFailure {
    Authorization,
    Missing,
    Timeout,
    Unavailable,
}

#[cfg(any(target_os = "macos", test))]
impl KeychainFailure {
    fn from_status(status: i32) -> Self {
        match status {
            // userCanceledErr, errSecAuthFailed, errSecInteractionNotAllowed
            -128 | -25293 | -25308 => Self::Authorization,
            -25300 => Self::Missing, // errSecItemNotFound
            _ => Self::Unavailable,
        }
    }
    fn error(self) -> io::Error {
        io::Error::new(io::ErrorKind::PermissionDenied, self)
    }
    pub(crate) fn classify(error: &io::Error) -> Option<Self> {
        error.get_ref()?.downcast_ref::<Self>().copied()
    }
}
// Restore errors can be formatted on worker threads outside the UI runtime.
#[cfg(any(target_os = "macos", test))]
static ENGLISH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(all(target_os = "macos", not(test)))]
pub(crate) fn set_keychain_locale(tag: &str) {
    ENGLISH.store(
        tag.split('-')
            .next()
            .is_some_and(|lang| lang.eq_ignore_ascii_case("en")),
        std::sync::atomic::Ordering::Relaxed,
    );
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn keychain_pending() -> &'static str {
    pending_text(ENGLISH.load(std::sync::atomic::Ordering::Relaxed))
}

#[cfg(any(target_os = "macos", test))]
fn pending_text(english: bool) -> &'static str {
    if english {
        "Waiting for macOS keychain access. If prompted, verify 吉吉 and allow access. If the keychain is unavailable, unlock your login keychain and reconnect."
    } else {
        "正在等待 macOS 钥匙串授权。若有系统弹窗，请核对是吉吉后允许访问。若钥匙串不可用，请解锁登录钥匙串后重新连接。"
    }
}

#[test]
fn keychain_wait_explains_the_next_step_in_both_languages() {
    let zh = pending_text(false);
    let en = pending_text(true);
    assert!(zh.contains("等待") && zh.contains("授权") && zh.contains("重新连接"));
    assert!(en.contains("Waiting") && en.contains("allow access") && en.contains("reconnect"));
}

#[cfg(target_os = "macos")]
pub(crate) fn keychain_notice() -> &'static str {
    if ENGLISH.load(std::sync::atomic::Ordering::Relaxed) {
        "After an update, check that the macOS request for your chat key is from 吉吉. If prompted, enter your keychain password (usually your Mac login password) only in the system dialog. Allow once or select Always Allow. If you deny access, your history stays on this Mac. Reconnect to try again."
    } else {
        "升级后若 macOS 请求访问聊天密钥，请核对请求来自吉吉。仅在系统弹窗要求时输入钥匙串密码（通常是 Mac 登录密码）。可允许本次访问或选「始终允许」。拒绝后原记录保留，可重新连接。"
    }
}

#[cfg(any(target_os = "macos", test))]
impl KeychainFailure {
    pub(crate) fn label(self, english: bool) -> &'static str {
        if english {
            return match self {
                Self::Authorization => {
                    "Keychain access was denied. Your history is intact. Unlock your login keychain, reconnect and verify the app before allowing access."
                }
                Self::Missing => {
                    "The original chat key is missing. Your history is intact. Restore your original login keychain and reconnect."
                }
                Self::Timeout => {
                    "Keychain access timed out. Your history is intact. Check for a macOS prompt, respond and reconnect."
                }
                Self::Unavailable => {
                    "The keychain is unavailable. Your history is intact. Open Keychain Access, unlock or restore your login keychain, then reconnect."
                }
            };
        }
        match self {
            Self::Authorization => {
                "未获得 macOS 钥匙串访问权限。请解锁登录钥匙串，重新连接并在系统弹窗中核对应用后授权。原记录已保留。"
            }
            Self::Missing => {
                "在 macOS 钥匙串中未找到原聊天密钥。请恢复原登录钥匙串后重新连接。原记录已保留。"
            }
            Self::Timeout => {
                "等待 macOS 钥匙串超时。请检查系统授权弹窗，处理后重新连接。原记录已保留。"
            }
            Self::Unavailable => {
                "无法访问 macOS 钥匙串。请打开「钥匙串访问」，解锁或恢复登录钥匙串后重新连接。原记录已保留。"
            }
        }
    }
}
#[cfg(any(target_os = "macos", test))]
impl std::fmt::Display for KeychainFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.label(ENGLISH.load(std::sync::atomic::Ordering::Relaxed)))
    }
}
#[cfg(any(target_os = "macos", test))]
impl std::error::Error for KeychainFailure {}

#[cfg(target_os = "macos")]
fn platform_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::TimedOut {
        KeychainFailure::Timeout.error()
    } else {
        error
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn platform_error(_: io::Error) -> io::Error {
    unavailable()
}

pub(crate) fn restore_error(error: &io::Error) -> String {
    #[cfg(any(target_os = "macos", test))]
    if let Some(reason) = error
        .get_ref()
        .and_then(|e| e.downcast_ref::<KeychainFailure>())
    {
        return reason.to_string();
    }
    #[cfg(target_os = "linux")]
    if let Some(reason) = error
        .get_ref()
        .and_then(|e| e.downcast_ref::<LinuxKeyringError>())
    {
        return reason.to_string();
    }
    if error.kind() == io::ErrorKind::PermissionDenied {
        "系统密钥库不可用、密钥丢失或记录验证失败。请解锁密钥库或恢复密钥，原文件已保留。无法恢复时可清除本机记录。".into()
    } else {
        "本机聊天记录无法读取，原文件已保留".into()
    }
}

#[cfg(all(target_os = "linux", test))]
#[test]
fn unavailable_keyring_explains_recovery_without_suggesting_deletion() {
    let missing = restore_error(&platform_error(io::ErrorKind::NotFound.into()));
    assert!(missing.contains("secret-tool") && missing.contains("安装"));
    for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::TimedOut] {
        let text = restore_error(&platform_error(kind.into()));
        assert!(text.contains("解锁") && text.contains("Secret Service"));
        assert!(text.contains("保留") && !text.contains("清除"));
    }
    assert!(!restore_error(&unavailable()).contains("secret-tool"));
}

pub(super) struct Vault(aead::LessSafeKey);
impl Vault {
    #[cfg(test)]
    pub(super) fn fixture() -> Self {
        Self(aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &random().unwrap()).unwrap(),
        ))
    }
    #[cfg(test)]
    pub(super) fn group_fixture_key(seed: [u8; 32]) -> Self {
        Self(aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &seed).unwrap(),
        ))
    }
    pub(super) fn load(root: &Path) -> io::Result<Self> {
        Self::load_with(root, platform)
    }
    fn load_with(root: &Path, access: fn(Option<&[u8]>) -> Material) -> io::Result<Self> {
        let path = root.join(".vault");
        let reference = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() > 0 && meta.len() <= 4096 => {
                Some(fs::read(&path)?)
            }
            Ok(_) => return Err(unavailable()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        if reference.is_none() && has_sealed(root)? {
            return Err(unavailable());
        }
        // An OS unlock prompt must not retain the archive lock indefinitely.
        // Only the caller may commit key references and change history files.
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        let create = reference.is_none();
        std::thread::Builder::new()
            .name("chat-vault".into())
            .spawn(move || {
                let _ = send.send(access(reference.as_deref()));
            })?;
        let (secret, wrapped) = receive
            .recv_timeout(std::time::Duration::from_secs(20))
            .map_err(|_| platform_error(io::ErrorKind::TimedOut.into()))?
            .map_err(platform_error)?;
        let key = aead::UnboundKey::new(&aead::AES_256_GCM, &secret).map_err(|_| unavailable())?;
        if create {
            let mut tmp = tempfile::NamedTempFile::new_in(root)?;
            std::io::Write::write_all(&mut tmp, &wrapped)?;
            tmp.as_file().sync_all()?;
            tmp.persist_noclobber(path)?;
        }
        Ok(Self(aead::LessSafeKey::new(key)))
    }
    // macOS may require an interactive decision after replacing the app.
    // Never wait for it under .chat-lock, and never create a replacement here.
    #[cfg(target_os = "macos")]
    pub(super) fn authorize_existing(chat: &Path) -> io::Result<Option<(Vec<u8>, Self)>> {
        let path = chat.join(".vault");
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Ok(meta) if meta.is_file() && meta.len() == 64 => {}
            _ => return Err(unavailable()),
        }
        let reference = fs::read(path)?;
        let (secret, _) = platform(Some(&reference)).map_err(platform_error)?;
        let key = aead::UnboundKey::new(&aead::AES_256_GCM, &secret).map_err(|_| unavailable())?;
        Ok(Some((reference, Self(aead::LessSafeKey::new(key)))))
    }

    pub(super) fn seal(&self, aad: &str, mut value: Vec<u8>) -> io::Result<Vec<u8>> {
        let mut nonce = [0; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| unavailable())?;
        self.0
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(aad.as_bytes()),
                &mut value,
            )
            .map_err(|_| invalid())?;
        let mut result = b"JJH2".to_vec();
        result.extend(nonce);
        result.extend(value);
        Ok(result)
    }
    pub(super) fn open<'a>(&self, aad: &str, value: &'a mut [u8]) -> io::Result<&'a [u8]> {
        let nonce = aead::Nonce::try_assume_unique_for_key(value.get(4..16).ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        self.0
            .open_in_place(nonce, aead::Aad::from(aad.as_bytes()), &mut value[16..])
            .map(|v| &*v)
            .map_err(|_| unavailable())
    }
}
fn has_sealed(root: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(root)? {
        let file = entry?;
        if file.file_type()?.is_dir() && super::digest(&file.path()) && has_sealed(&file.path())? {
            return Ok(true);
        }
        if file.file_name() == ".v2" {
            return Ok(true);
        }
        if file.file_type()?.is_file() && file.path().extension().is_some_and(|s| s == "json") {
            let mut b = [0; 4];
            std::io::Read::read_exact(&mut fs::File::open(file.path())?, &mut b)?;
            if &b == b"JJH2" {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
type Secret = Zeroizing<Vec<u8>>;
type Material = io::Result<(Secret, Vec<u8>)>;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn random() -> io::Result<Secret> {
    let mut v = Zeroizing::new(vec![0; 32]);
    SystemRandom::new()
        .fill(&mut v)
        .map_err(|_| unavailable())?;
    Ok(v)
}
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn reference_id(data: Option<&[u8]>) -> io::Result<String> {
    match data {
        None => Ok(super::key(&["vault", &format!("{:x?}", *random()?)])),
        Some(v) if v.len() == 64 && v.iter().all(u8::is_ascii_hexdigit) => {
            String::from_utf8(v.to_vec()).map_err(|_| invalid())
        }
        _ => Err(invalid()),
    }
}
#[cfg(target_os = "macos")]
fn platform(data: Option<&[u8]>) -> Material {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    const SERVICE: &str = "top.maplayer.collaboration.history";
    let id = reference_id(data)?;
    let failure =
        |e: security_framework::base::Error| KeychainFailure::from_status(e.code()).error();
    if data.is_none() {
        set_generic_password(SERVICE, &id, &random()?).map_err(failure)?
    }
    Ok((
        Zeroizing::new(get_generic_password(SERVICE, &id).map_err(failure)?),
        id.into_bytes(),
    ))
}
// Only inspect public collection metadata inside the existing timeout.
// Missing gdbus or an unknown alias must not prevent first-time provisioning.
#[cfg(target_os = "linux")]
fn check_collection() -> io::Result<()> {
    use std::process::Command;
    std::fs::metadata(TOOL)?;
    let call = |args: &[&str]| {
        Command::new("/usr/bin/gdbus")
            .args([
                "call",
                "--session",
                "--timeout",
                "3",
                "--dest",
                "org.freedesktop.secrets",
                "--object-path",
            ])
            .args(args)
            .output()
    };
    let Ok(alias) = call(&[
        "/org/freedesktop/secrets",
        "--method",
        "org.freedesktop.Secret.Service.ReadAlias",
        "default",
    ]) else {
        return Ok(());
    };
    if !alias.status.success() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            LinuxKeyringError::ServiceDown,
        ));
    }
    let Ok(value) = std::str::from_utf8(&alias.stdout) else {
        return Ok(());
    };
    let Some(path) = value
        .split('\'')
        .nth(1)
        .filter(|v| v.starts_with('/') && *v != "/")
    else {
        return Ok(());
    };
    if let Ok(result) = call(&[
        path,
        "--method",
        "org.freedesktop.DBus.Properties.Get",
        "org.freedesktop.Secret.Collection",
        "Locked",
    ]) && result.status.success()
        && result.stdout.starts_with(b"(<true>,)")
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            LinuxKeyringError::Locked,
        ));
    }
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn distinct_keyring_guidance() {
    for (reason, expected) in [
        (LinuxKeyringError::ServiceDown, "启动"),
        (LinuxKeyringError::Locked, "已锁定"),
    ] {
        let error = io::Error::new(io::ErrorKind::PermissionDenied, reason);
        let text = restore_error(&platform_error(error));
        assert!(text.contains(expected) && text.contains("已保留"));
    }
}

#[cfg(target_os = "linux")]
fn platform(data: Option<&[u8]>) -> Material {
    use std::process::{Command, Stdio};
    let id = reference_id(data)?;
    check_collection()?;
    let args = ["application", "top.maplayer.collaboration", "vault", &id];
    if data.is_none() {
        let mut child = Command::new(TOOL)
            .args(["store", "--label=吉吉本机聊天记录"])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let raw = random()?;
        let value = Zeroizing::new(raw.iter().map(|x| format!("{x:02x}")).collect::<String>());
        std::io::Write::write_all(
            &mut child.stdin.take().ok_or_else(unavailable)?,
            value.as_bytes(),
        )?;
        if !child.wait()?.success() {
            return Err(unavailable());
        }
    }
    let output = Command::new(TOOL).arg("lookup").args(args).output()?;
    let bytes = Zeroizing::new(output.stdout);
    let value = std::str::from_utf8(&bytes)
        .map_err(|_| invalid())?
        .trim_end();
    if !output.status.success()
        || value.len() != 64
        || !value.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(unavailable());
    }
    let mut secret = Zeroizing::new(Vec::new());
    for i in (0..64).step_by(2) {
        secret.push(u8::from_str_radix(&value[i..i + 2], 16).map_err(|_| invalid())?)
    }
    Ok((secret, id.into_bytes()))
}
#[cfg(target_os = "windows")]
pub(super) fn powershell(script: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(
        std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_default())
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    cmd
}
#[cfg(target_os = "windows")]
fn platform(data: Option<&[u8]>) -> Material {
    let out = powershell(
        r#"
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($env:JJ_WRAPPED) {
      $wrapped=[Convert]::FromBase64String($env:JJ_WRAPPED)
      $key=[Security.Cryptography.ProtectedData]::Unprotect($wrapped,$null,$scope)
    } else {
      $key=New-Object byte[] 32
      [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($key)
      $wrapped=[Security.Cryptography.ProtectedData]::Protect($key,$null,$scope)
    }
    $stdout=[Console]::OpenStandardOutput()
    $stdout.Write($key,0,32)
    $ref=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($wrapped))
    $stdout.Write($ref,0,$ref.Length)
    "#,
    )
    .env(
        "JJ_WRAPPED",
        std::str::from_utf8(data.unwrap_or_default()).map_err(|_| invalid())?,
    )
    .output()?;
    let mut bytes = Zeroizing::new(out.stdout);
    if !out.status.success() || bytes.len() <= 32 {
        return Err(unavailable());
    }
    let wrapped = bytes.split_off(32);
    Ok((bytes, wrapped))
}
#[cfg(all(target_os = "android", feature = "android-documents"))]
fn platform(data: Option<&[u8]>) -> Material {
    let mut bytes = Zeroizing::new(
        crate::android_documents::history_key(data.unwrap_or_default()).ok_or_else(unavailable)?,
    );
    if bytes.len() <= 32 {
        return Err(unavailable());
    }
    let wrapped = bytes.split_off(32);
    Ok((bytes, wrapped))
}
#[cfg(not(any(
    target_os = "macos",
    target_os = "linux",
    target_os = "windows",
    all(target_os = "android", feature = "android-documents")
)))]
fn platform(_: Option<&[u8]>) -> Material {
    Err(unavailable())
}

#[cfg(test)]
#[test]
fn mac_keychain_failure_preserves_reference_and_rows() {
    for (reason, expected) in [
        (KeychainFailure::from_status(-128), "授权"),
        (KeychainFailure::from_status(-25300), "未找到"),
        (KeychainFailure::Timeout, "超时"),
        (KeychainFailure::from_status(-1), "无法访问"),
    ] {
        let message = restore_error(&reason.error());
        assert!(
            message.contains(expected) && message.contains("保留") && !message.contains("清除")
        );
    }
    let dir = tempfile::tempdir().unwrap();
    let reference = dir.path().join(".vault");
    let row = dir.path().join("test.json");
    fs::write(&reference, b"existing").unwrap();
    fs::write(&row, b"JJH2fixture").unwrap();
    let denied = Vault::load_with(dir.path(), |reference| {
        assert_eq!(reference, Some(b"existing".as_slice()));
        Err(KeychainFailure::from_status(-25293).error())
    })
    .err()
    .unwrap();
    assert_eq!(denied.kind(), io::ErrorKind::PermissionDenied);
    #[cfg(target_os = "macos")]
    assert!(restore_error(&denied).contains("授权"));
    assert_eq!(fs::read(reference).unwrap(), b"existing");
    assert_eq!(fs::read(row).unwrap(), b"JJH2fixture");
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn mac_keychain_existing_restore_explains_recovery() {
    for (error, reason) in [
        (KeychainFailure::from_status(-128).error(), "授权"),
        (KeychainFailure::from_status(-25293).error(), "授权"),
        (platform_error(io::ErrorKind::TimedOut.into()), "超时"),
        (KeychainFailure::from_status(-25300).error(), "未找到"),
    ] {
        let text = restore_error(&error);
        assert!(
            text.contains(reason) && text.contains("重新连接") && text.contains("原记录已保留")
        );
    }
}
