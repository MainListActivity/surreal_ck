# 吉吉 · NSH 交互预览

这是独立的 Rust + NSH 0.4.0 原生根 `App`，没有 WebView，不依赖开发服务器。与 `web/src/collaboration` 使用同一套图稿和示例内容。它不替换正式入口，不使用正式版的身份、网络、更新或媒体服务，退出后清空演示数据。

从仓库根目录执行（需要 Rust、rustup；桌面版 Linux 还需要 GTK 4.14+、GStreamer 开发库和图形会话）：

```sh
scripts/native-client/cargo-guarded.sh run --manifest-path native-client/preview/Cargo.toml --features desktop
scripts/native-client/cargo-guarded.sh test --manifest-path native-client/preview/Cargo.toml --lib --tests
scripts/native-client/cargo-guarded.sh clippy --manifest-path native-client/preview/Cargo.toml --lib --tests -- -D warnings
```

脚本默认使用仓库指定的 1.99.1；如已安装较新的稳定版，可用 `NSH_TOOLCHAIN=stable`。默认预览窗口为 1366 × 900，宽度 ≤ 820 时会话列表和聊天变为前进、返回两级页面。`Ctrl/⌘ + K` 聚焦会话搜索，`Esc` 关闭浮层。可从产品设计组的群公告进入评审、从「问问吉吉」插入草稿、切换会话、打开文件、进入会议预览。

## 图标与资源

- `web/src/collaboration/Cat.svelte` 是黑猫源图。`python3 native-client/scripts/brand_icon.py verify` 校验原生 SVG、macOS ICNS、Windows ICO 与 PNG。更新品牌图后用 `generate` 重新导出（rsvg-convert 2.60.0）。
- `python3 native-client/preview/generate_assets.py` 从现有 `@lucide/svelte` 和原型图稿重新生成图标和内嵌图片，需要 ImageMagick。正常运行不需要重新生成。
- macOS 可将本地预览打包到新的 `.app` 以显示 Dock 图标，非正式签名或分发包：

```sh
scripts/native-client/cargo-guarded.sh build --manifest-path native-client/preview/Cargo.toml --features desktop
python3 -B native-client/preview/bundle_macos.py "${NSH_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/surreal-ck/nsh-target}/debug/jiji-preview" /tmp/吉吉预览.app
python3 native-client/scripts/brand_icon.py verify-bundle /tmp/吉吉预览.app
open /tmp/吉吉预览.app
```

## 正式接线前

聊天、通讯录和会议为内存示例；附件选择器只展示样本、PDF 显示封面、不写磁盘，吉吉回复由本地模板生成。业务接线点见 `src/lib.rs` 的 TODO。正式入口需沿用现有更新门与登录流程，用真实成员、消息和传输事件驱动 UI，不能把预览数据作为线上回退。
