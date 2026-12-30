use std::path::PathBuf;

/// Android 0.4.0 Rust API 尚未暴露 Context.filesDir，缺原生桥时拒绝猜测沙箱路径。
pub fn private_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")))
            .filter(|p| p.is_absolute())
            .map(|p| p.join("top.maplayer.collaboration"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|p| {
                PathBuf::from(p).join("Library/Application Support/top.maplayer.collaboration")
            })
            .filter(|p| p.is_absolute())
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("SurrealCollaboration"))
            .filter(|p| p.is_absolute())
    }
    #[cfg(all(target_os = "android", feature = "android-documents"))]
    {
        surreal_ck_native_updater_platform::android::private_data_dir()
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "windows",
        all(target_os = "android", feature = "android-documents")
    )))]
    {
        None
    }
}
