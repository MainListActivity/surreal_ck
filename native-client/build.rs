fn main() {
    // These are Cargo's actual resolved features, including transitive flags.
    // A compile-time rejection in lib.rs protects customer package binaries.
    println!("cargo:rerun-if-env-changed=SURREAL_CK_CUSTOMER_PACKAGE");
    let marked = std::env::var_os("CARGO_FEATURE_CUSTOMER_COLLABORATION").is_some();
    if std::env::var_os("SURREAL_CK_CUSTOMER_PACKAGE").is_some() {
        assert!(
            marked,
            "customer package is missing the mandatory customer-collaboration Cargo feature"
        );
    }
    if marked {
        let os = std::env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
        let native = std::env::var_os("CARGO_FEATURE_EXPERIMENTAL_ENTERPRISE_MEETING").is_some();
        let roster = std::env::var_os("CARGO_FEATURE_EXPERIMENTAL_NATIVE_ROSTER_SFU").is_some();
        assert!(
            !roster && native == (os == "macos"),
            "customer package native meeting feature does not match target OS"
        );
        println!(
            "cargo:warning=customer-package-meeting-policy:{os}:{}",
            if native { "native" } else { "web-only" }
        );
    }
    println!("cargo:rerun-if-env-changed=SURREAL_UPDATE_CONFIG_JSON");
    println!("cargo:rustc-check-cfg=cfg(manual_update_preview)");
    // 平台更新桥或嵌入信任配置都要求走强制更新，优先于可叠加的预览 feature。
    let mandatory_updates = [
        "CARGO_FEATURE_MACOS_AUTO_UPDATE",
        "CARGO_FEATURE_WINDOWS_AUTO_UPDATE",
        "CARGO_FEATURE_ANDROID_AUTO_UPDATE",
        "SURREAL_UPDATE_CONFIG_JSON",
    ]
    .into_iter()
    .any(|name| std::env::var_os(name).is_some());
    if std::env::var_os("CARGO_FEATURE_GITHUB_MANUAL_UPDATES").is_some() && !mandatory_updates {
        println!("cargo:rustc-cfg=manual_update_preview");
    }
}
