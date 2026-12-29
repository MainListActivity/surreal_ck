# 吉吉原生协作客户端（开发中）

NSH 0.4.0 + Rust 原生界面，不使用 WebView。独立 Cargo workspace，不改变既有 Web 应用。

## 最新打包状态（2026-11-28）

Windows 和 macOS 正式打包使用手写 `src/main.rs` 和平台 updater。Android 标准流程合并 updater、SAF、OAuth、媒体 DEX、manifest 和双 ABI host。Cargo 默认 features 仍为空，完整安装器走仓库打包脚本。正式 macOS 打包排除手动更新预览 feature，启用平台 updater 或嵌入更新配置时客户端始终进入强制更新门。桌面发布预检按最终安装器回执绑定的包证据、源码、更新配置、媒体清单和平台签名状态核验。

[#319](https://github.com/MainListActivity/surreal_ck/pull/319) 与 [#327](https://github.com/MainListActivity/surreal_ck/pull/327) 的普通 CI 构建验证了 Windows 未签名安装器、Android 测试签名包及 macOS 双架构原生编译检查。正式 DMG 打包、公证与生产接收开关另有门禁。Windows 可生成未签名验收包，进入强制更新渠道仍要求应用与安装器通过 Authenticode。

macOS 双架构与 Windows 的原生候选探针、真实 Transfer、子进程中断及生产禁用门测试均已通过，Windows 三个单独执行的 symlink 负例也通过。生产接收保持关闭。进程中断测试覆盖落盘提交边界和中断后新传输，自动回收遗留暂存、实际磁盘耗尽及跨用户隔离仍需独立验收。[原生接收 CI](https://github.com/MainListActivity/surreal_ck/actions/runs/45988018879)

三种桌面媒体运行时候选已在原生 CI 构建，完成清空 PATH、VP8/Opus、ffplay 和设备后端的合成验证。正式锁仍未启用，须完成再分发审批、macOS 媒体二进制签名与固定清单，再验证正式包。生产身份注册、固定更新信任根与 feed、正式签名公证、干净设备安装和升级仍待回执。[媒体候选 CI](https://github.com/MainListActivity/surreal_ck/actions/runs/45790178370) · [M-11 审计](../.scratch/meeting-and-collaboration/issues/11-native-client-release-signing-pipeline.md)

下文保留开发阶段的历史边界和证据，涉及“默认包/实验宿主”的旧描述以本节和实际打包脚本为准。完整包目标尚未交付。

## 当前可验证内容

- 原生启动更新门禁；没有生产更新信任根和服务配置时强制锁定，不创建业务会话。
- 协作组件接入真实 WebRTC 数据通道：手工邀请/应答、复制连接码、中文消息、错误状态、关闭连接。
- 未内置公网服务或凭据；用户可显式填写STUN，直连失败后手动选择自己的TURN配置重建连接。对端包含relay候选时标明路径待核验，不把候选当作已选中路径；公网互通仍未验证。
- 不把通道成功写入称作对方已收到/已读。失败时保留消息输入；内存列表上限1000条。
- 桌面文件UI已接入真实流式协议：选择后确认发送、接收方选择新路径/拒绝、进度、取消、SHA256与原子无覆盖落盘、最终ACK。Android默认包仍禁用文件桥；显式实验宿主已打包SAF，运行验收尚未完成。
- 企业身份UI已接入系统浏览器/桌面受限loopback、真实验签和当前工作区只读成员；需要已注册原生回调与正确客户端配置，可显式选择public PKCE discovery模式。工作区切换只在用户点击后执行，完整验证和成员读取成功才替换会话。当前未配置、不声称生产登录成功；成员目录未与手工P2P身份绑定，没有消息历史同步。
- 桌面媒体接线正在验证：每次显式选择设备后启动原生FFmpeg采集，通过WebRTC发送；接收音频/视频分别确认。Linux使用GTK原生RGBA视图；macOS/Windows有默认关闭的实验宿主接线，尚未通过目标平台运行验收。默认Android包不启用媒体；阶段五实验宿主已打包，但设备验收未通过。真实设备、两机网络与GUI仍待验收，不用合成数据测试代替。
- 当前协作设计基准：[最新设计入口](../docs/design/README.md)，源文件为 [web/src/collaboration](../web/src/collaboration/)。#1338 已对齐部分原生页面，尚未完成完整设计还原与真实业务验收。

## 企业会话实验整合（2026-11-11）

`experimental-enterprise-media,experimental-enterprise-files` 显式启用组织信令会话中的媒体和文件入口，默认构建不启用。媒体在SDP之前挂接但默认不采集、不播放；只有用户明确操作后启动。停止/隐私区不随账户设置折叠消失，切身份和停止聊天先同步禁止新操作，再等待真实清理。逐源采集、播放、会话代次与操作ID控制最终回执，旧Stop回执不能清除新Start待确认状态。

企业文件使用同一授权会话的数据通道，接收需显式确认新位置。退出、成员撤销、断线会停止新传输并等待清理；已保存事实单独保留，取消不承诺对端未保存。回执仅显示给原身份代次；Android企业接收保存在私有区，导出仍禁用。macOS/Windows安全接收和真实设备流程未获本轮验证。

本轮完整客户端103单测与6个Headless界面用例通过，包含真实媒体控制对象的停止协议和文件UI生命周期负例，但不是生产登录、真实摄像头/麦克风、Android设备或公网TURN验收。既有真实同机UDP企业文字证据单独保留；新增真实OS UDP文件闭环2/2已通过（本地RECORD/API夹具、显式确认、保存SHA/ACK和撤销保留账本），不是生产或公网验收。另有独立合成VP8企业媒体闭环2/2通过：真实OS UDP、原生解码、FramePublisher RGBA与撤销自动关闭；测试注入绕过设备采集，没有GTK显示或硬件验收。生产更新门、身份配置及发布前提不变。

## 本地验证

Rust 1.97+，建议使用固定工具链。NSH CLI 0.4.0。

本机磁盘有限时，所有本地 cargo 命令改走防护脚本：所有 worktree 共用一个编译目录（默认 `~/.cache/surreal-ck/nsh-target`），本地只保留行号调试信息并关闭增量编译，剩余空间低于 `NSH_MIN_FREE_GB`（默认 8G）拒绝编译，编译目录超过 `NSH_MAX_TARGET_GB`（默认 12G）自动清理。只用环境变量覆盖本地构建，不改 `Cargo.toml`，CI 与发布构建不受影响。

```sh
scripts/native-client/cargo-guarded.sh test --manifest-path native-client/Cargo.toml --lib --tests
scripts/native-client/cargo-guarded.sh run --manifest-path native-client/Cargo.toml --features desktop
# 改界面后截取四个主页面（明/暗 + 窄屏）做对比
scripts/native-client/nsh-screenshots.sh /tmp/nsh-shots
```

```sh
cargo test --manifest-path native-client/Cargo.toml --lib --tests
cargo clippy --manifest-path native-client/Cargo.toml --lib --tests -- -D warnings
cargo run --manifest-path native-client/Cargo.toml --features desktop
```

Linux原生构建需要GTK >=4.14、GStreamer开发库和平台编译工具。desktop feature 只用于桌面binary；接入原生视频组件后，Linux测试也需要上述GTK开发库。NSH原生根App对Android可直接由NSH打包，无需desktop feature。

官方 Linux x86_64 安装包支持 Debian 13 和 Ubuntu 24.04 LTS。在图形桌面解包后，按包内 `README.md` 安装 APT 运行库，先运行 `./check-runtime.sh`，再启动 `./SurrealCollaboration`。安全更新连接失败时，可以按页面提示检查网络、DNS 或代理，然后重新检查。通过可信更新策略验证后才能进入协作空间。[Linux 安装与发布说明](../scripts/native-client/README.md#linux-运行时及-release-说明)

Linux 名册大会通过独立实验 feature 接入私有 LiveKit SFU，不使用内部会议 Mesh。安装 Clang 21、libc++ 21 和 libc++abi 21 后构建：

```sh
CC=clang-21 CXX=clang++-21 LIBCLANG_PATH=/usr/lib/llvm-21/lib \
  cargo build --locked --manifest-path native-client/Cargo.toml \
  --features desktop,experimental-native-roster-sfu
```

在「会议 → 名册核验大会」粘贴邀请并核验，无需参会人账号。主持人先登录并明确选择管理员工作区。外部席位默认只听，获准后仍须在本机点击开麦。主持人可在当前大会指定工作区成员担任协办人；协办授权随媒体房间销毁，仅允许共享屏幕。Android 参见 [实验宿主打包说明](android-host/README.md#名册会议-sfu实验)，不支持屏幕共享。

```sh
cd native-client
nsh package --target android --abi arm64-v8a,x86_64
```

Android默认本地测试签名不能当作正式发布身份，必须明确标注。macOS/Windows由相应平台CI构建，Windows需要额外安装器。

## 必须完成的发布门

启动已接入 native-updater 的真实 HTTPS 策略读取、签名校验、原子状态保存、Linux 安装和进程重启接口；只有 Ready 结果才挂载协作界面。构建变量 SURREAL_UPDATE_CONFIG_JSON 只能嵌入公开信任配置，不能包含私钥。尚无生产公钥与端点，当前包保持锁定。macOS/Windows安装桥尚未完成平台验收；Android实验宿主已通过JNI安全取得 Context.filesDir 并打包PackageInstaller桥，但实际升级验收仍待完成。没有绕过开关，不得把包安装成功等同于业务可用。

macOS 正式发布由 CI 在临时钥匙串导入已有的 Developer ID 证书并保存 Apple 公证凭据。仓库管理员需配置 `MACOS_SIGN_IDENTITY`、`MACOS_SIGN_CERT_P12_BASE64`、`MACOS_SIGN_CERT_PASSWORD`、`APPLE_NOTARY_KEY_P8_BASE64`、`APPLE_NOTARY_KEY_ID`、`APPLE_NOTARY_ISSUER_ID` 和 `SPARKLE_PUBLIC_ED_KEY` secrets，以及固定的 `SPARKLE_FEED_URL` 仓库变量。Windows 如使用已有可导入的代码签名证书，配置 `WINDOWS_CERT_THUMBPRINT`、`WINDOWS_SIGN_CERT_PFX_BASE64` 和 `WINDOWS_SIGN_CERT_PASSWORD` secrets，CI 仅在正式打包时导入证书。正式分发还需要获批的桌面媒体运行时和原生安装、文件接收及升级验收回执。

Linux桌面已编译；初版headless模型/门禁/协作UI测试通过。GUI窗口受当前云机socket能力限制；Android交叉构建和模拟器验证以最新运行报告为准，未完成不标通过。

品牌图 assets/brand.svg 与 macOS App 图标 assets/app-icon/AppIcon.{svg,icns} 由 scripts/brand_icon.py（export-brand.py 调用）从仓库原有 Logo.svelte 精确导出几何与配色，不使用生成式近似 Logo。App 图标在 1024 画布内留 100 边距，用 resvg 0.46.0 栅格化为 iconutil 同组 PNG 条目，hash 锁定在 assets/app-icon/app-icon.lock.json。预览与正式 macOS 打包器都只通过 `install_app_icon()` 安装该 icns，复制前后校验源 hash 与资源内容，并拒绝旧的顶层 assets/icon.icns。Logo 变化后需运行 `python native-client/scripts/brand_icon.py generate` 并审核；`verify` 不需要栅格化器。

## 阶段二身份与平台配置

客户端只从编译环境固化公开身份端点（SURREAL_CK_OIDC_ISSUER、SURREAL_CK_API_BASE_URL、SURREAL_CK_OIDC_CLIENT_ID、SURREAL_CK_OIDC_AUDIENCE、SURREAL_CK_NATIVE_REDIRECT_URI、SURREAL_CK_SURREAL_URL、SURREAL_CK_SURREAL_NS）。不得填入client secret。身份令牌只在应用后台内存存在，退出登录或关闭应用会丢弃，折叠面板不会退出；不会写文件/日志。Android自定义scheme身份回调已接入默认关闭的实验宿主，候选回调尚未获生产注册或设备登录验收。详细协议与注册阻塞见 ../native-identity/README.md。

正式发布作业从同名仓库变量读取这些公开身份配置和 `SURREAL_UPDATE_CONFIG_JSON`。Android 使用包中注册的固定回调。CI 在编译前校验输入格式和回调契约。

macos-auto-update为默认关闭的实验feature。启用需要真实Sparkle SDK、相应平台构建与正确签名清单；本地Linux编译不代表macOS桥已验证。默认发行包不启用Android桥；下面的实验宿主显式打包后才启用。

## 阶段三 Android 实验宿主

`android-host/` 与 `scripts/native-client/build-android-host.sh`、`package-android-host.py` 提供显式实验构建：把更新与 SAF Java、manifest 组件和真实双 ABI JNI 库加入 APK，保留原 NSH 资源。需要现有签名 key 和 `--enable-experimental-host`，默认 Release 流程不启用它。

启用且宿主初始化成功时：发送先由 SAF 导入 app 自有缓存（单文件256MiB、总缓存512MiB上限），用户再确认发送。接收按钮明确保存到应用私有文件区，完整校验落盘后才确认对端；导出到系统文档位置是另一个用户操作。仅释放自有导入副本，不删除用户原始文档。缺更新安装来源授权时明确提示并保持锁定，不跳设置或代点许可。

实验APK已完成DEX/manifest、JNI双ABI、资源保留、签名和16KiB对齐检查；模拟器已实际启动并确认PackageManager/Activity服务就绪；固定SHA256 ab2e3d99… 的实验APK已获得真实安装Success、pm路径与系统dexopt证据；启动命令超时且后续模拟器发生系统崩溃，未得到有效Activity/截图或交互验收；已停止重复冷启动。此状态不能替代SAF交互、PackageInstaller升级、设备媒体采集的实机验收。网络/配置失败可以重新检查更新，每次都重新完整验证，不存在绕过按钮。

## 阶段四桌面媒体边界

所有采集和接收默认关闭，打开设置不会触发设备。隐私状态与停止按钮不随设置折叠隐藏；关闭未获确认时保留警告，不能用普通断线信息覆盖。视频仅发布真实解码帧到有界最新帧缓冲，不经过WebView、PNG或JSON像素传输。停止视频或更换会话清除旧画面并创建新流ID。

目前依赖本机FFmpeg/ffplay，不包含可交付的完整桌面媒体运行时。Linux屏幕仅支持显式X11区域（640×360、15fps），Wayland portal与系统窗口选择器未实现；macOS/Windows采集入口尚无目标设备实测。没有自动打开摄像头、麦克风或播放远端音频，也没有声称当前APK支持媒体采集。

媒体会话的真实FFmpeg编码、虚拟网络ICE/DTLS/SRTP、解码回调测试与GTK原生组件编译已通过。这不代表公网、声画同步、系统权限或可见窗口验收通过。所有业务仍受真实生产更新门禁约束。

## 阶段五可选链路

- 原生public-client登录通过编译配置 `SURREAL_CK_OIDC_TOKEN_MODE=public-pkce-discovery` 和 `SURREAL_CK_OIDC_ALLOWED_HOSTS` 精确主机白名单显式启用；默认仍为既有proxy。严格验证discovery的issuer、HTTPS443、端点host、PKCE和签名算法，不跟随重定向、不降级、不保存refresh token。真实client登记和线上联调仍未完成。
- 原生UI提供真实工作区列表和显式切换。失败保留原已验证会话和成员，过期/退出会清除；不自动取第一个工作区。
- ICE高级设置不默认选择服务；TURN密码遮罩且只留内存，Debug脱敏。手动中继回退重新交换连接码，不静默切路。当前不支持stuns:，明确拒绝而非降级。
- `android-native-media` 默认关闭，仅供同时打包MediaProvider/Activity/前台服务/JNI的实验宿主。进入通话页不自动采集或播放；Starting、Stopping、Running、Unconfirmed各自保留真实状态。停止全部媒体与聊天断开不同，未确认释放禁止替换会话。新媒体宿主已产出test-only APK，hash与静态检查见 android-host/STAGE5-MEDIA-VALIDATION.md；设备证据单独绑定新APK，不继承阶段三旧APK安装结果。
- macOS AppKit与Windows Direct2D后端在独立crate有默认关闭的实验feature；其真实绘制API静态目标检查不等于完整NSH平台链接或GUI验收，客户端默认仍仅启用Linux视频视图。

阶段五Linux客户端35项单元测试和4项Headless交互测试通过，严格clippy通过；包括配置脱敏、显式中继回退、工作区切换回滚、迟到结果拒绝与可滚动设置/常驻停止动作。Android媒体实际权限、硬件、前台服务和Surface仍待稳定设备验收。


## 默认关闭的桌面实验视频宿主

仅在对应原生开发环境显式使用 `--features desktop,experimental-macos-video` 或 `--features desktop,experimental-windows-video`。它们同时连接原生根注册、手写入口注册和视频能力门闩，界面显示实验未验收提示；仅开启依赖后端 feature 不会误启用客户端视频。默认构建和 Release 不启用这两个 feature。仍需要本平台完整编译、真实窗口/帧、权限与运行时验收，不能把跨平台类型检查称为可用产品。

Android SAF 最终销毁取消的后续源码修复尚未重打入已有 APK；c936/r2 的具体证据和来源以 `android-host/DEVICE-VALIDATION.md` 为准。

## Windows 更新宿主实验入口

`windows-auto-update` 默认关闭，必须使用包含本仓库 `src/main.rs` 的桌面入口。入口在 NSH 初始化前处理固定 helper 模式；生成的 NSH runner 没有该入口，平台桥会明确拒绝，不能作为已支持自动更新的包发布。核心签名策略与下载 hash 通过后，原生 helper 校验私有目录 ACL、重解析点、安装器及当前程序的 Authenticode 证书 SHA256；握手完成且业务尚未挂载时退出旧进程。新进程仍重新经过更新门禁，交接成功不等于安装成功或 Ready。

此实现尚无完整 Windows 客户端原生链接、ACL/WinTrust/Inno/重启系统验收；未签名预览程序不能通过此桥。目标 API 原样源码检查和协议负例不替代真实系统验证。详细限制见 `../native-updater-platform/windows/NATIVE-HOST.md`。

## 预览渠道手动更新（github-manual-updates）

- 此入口只在启用预览 feature 且没有平台强制更新器和嵌入更新配置的构建中启用。
- 入口在「设置 → 软件更新」，不在首屏。显示本地版本、远端版本、安装方式与最近一次结果。
- 「下载来源：GitHub / 第三方代理」是单选，只决定安装包字节从哪里下载，切换不联网；「检查更新」是独立按钮，真正请求 GitHub API。
- 版本号、官方资产地址与 SHA-256 只来自 `api.github.com`（TLS + 主机白名单）。第三方代理（ghfast.top）只承载字节，大小与 SHA-256 必须与 GitHub 官方摘要一致才保存；GitHub API 不可达时检查直接失败，不改信代理提供的版本或校验值。没有第一方可独立验证的清单前，不提供“代理元数据”线路。
- 失败分别提示：GitHub API 非 2xx、速率限制（403/429）、超时、TLS 失败、无法连接、发布中无兼容安装包、摘要缺失/格式无效、下载失败（注明来源和原因）、大小不符、SHA-256 不符、目标文件已存在且内容不同。
- 下载先写临时文件，再以 hard link 发布，绝不覆盖已有文件；已存在同 SHA-256 的文件则直接复用。
- 预览版只下载并校验，提示“预览版不会自动安装或升级”，需手动打开 DMG 替换旧版并在设置中确认版本；绝不把下载成功称为升级成功。正式自动更新仍走签名/公证、原生安装器与重启后版本核对（`macos-auto-update` / Sparkle），本渠道不绕过这些安全门。
- 测试中的 0.1.1 只是受控候选夹具，用于覆盖“有新版本→下载”路径，不是已发布承诺；分支版本仍为 0.1.0。
