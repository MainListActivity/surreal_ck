import type { Locale } from "./locales";

type Copy = {
  currentRelease: string;
  timeFallback: string;
  checksumsTitle: string;
  checksumsLink: string;
  deviceMatch: string;
  unsupportedTitle: string;
  unsupportedIntro: string;
  appleIntro: string;
  badge: string;
  heading: string;
  overview: string;
  metadata: readonly [string, string, string, string];
  noMatchingPackage: string;
  featuresTitle: string;
  limitsTitle: string;
  features: readonly { title: string; description: string }[];
  limits: readonly { title: string; description: string }[];
  installTitle: string;
  installIntro: string;
  macInstall: string;
  windowsInstall: string;
  androidInstall: string;
  appleHelp: string;
  microsoftHelp: string;
  androidHelp: string;
  keychainTitle: string;
  keychain: string;
};

export const desktopReleaseCopy: Record<Locale, Copy> = {
  zh: {
    currentRelease: "当前客户端版本",
    timeFallback: "启用 JavaScript 后按访客设备时区显示发布时间。",
    checksumsTitle: "所有正式安装包的校验值",
    checksumsLink: "下载校验清单 SHA256SUMS.txt",
    deviceMatch: "当前设备",
    unsupportedTitle: "在浏览器中使用吉吉",
    unsupportedIntro: "当前设备没有匹配的客户端安装包，请使用网页版进入工作区。",
    appleIntro: "iPhone 和 iPad 暂无客户端，请使用网页版进入工作区。",
    badge: "版本 0.1.5",
    heading: "0.1.5 版本说明",
    overview: "了解吉吉 0.1.5 的新功能、已知限制，以及安装与升级注意事项。",
    metadata: ["版本号", "发布时间", "当前设备安装包及大小", "SHA-256 校验值"],
    noMatchingPackage: "当前设备无匹配安装包",
    featuresTitle: "新增与改进",
    limitsTitle: "已知限制",
    features: [
      { title: "本机加密记录与历史搜索", description: "启用后，本机成功保存的单聊消息和文件传输元数据采用加密存储。可在已授权的当前单聊中搜索本机历史，不是跨设备备份。" },
      { title: "文件汇总与会话文件", description: "按文件名、大小、时间和状态查看启用后本机确认完成的文件收发记录。" },
      { title: "会话管理与在线群聊", description: "支持未读、显式标为已读、置顶、免打扰，以及 3–8 人（含自己）的在线文字群聊（实验功能）。" },
      { title: "会议首页与会前检查", description: "从会议首页进入会议，会前检查本机设备。Mac 的实验性原生会议按真实连接状态显示。" },
      { title: "清除当前账号的本机记录", description: "账号面板提供二次确认，先停止当前活动连接，再清理当前登录账号在本机的记录。" },
    ],
    limits: [
      { title: "旧聊天无法恢复", description: "0.1.4 及更早的正式发布版本从未保存聊天记录。升级不会恢复这些旧消息，记录从启用后成功保存的内容开始，旧客户端也无法读取新版密文。" },
      { title: "文件与历史的范围", description: "文件汇总只展示元数据，不能从汇总打开或下载单个文件；不支持群文件。历史搜索仅限已授权的当前单聊，并行文字模式不提供历史搜索或文件侧栏。" },
      { title: "在线文字群聊（实验功能）", description: "每组 3–8 人（含自己），所有群成员须同时在线、连接就绪才可发送文字。离线不能接收，不会离线补发；已成功保存的群聊文字仅在本机加密保留。不是全局在线状态，也不支持群聊附件或通话。" },
      { title: "较小的窗口", description: "窗口缩得很小时，文件区按钮可能要向下滚动或放大窗口才能看全。" },
      { title: "会议平台差异", description: "原生会议目前仅限启用实验功能的 Mac 客户端；其他系统打开网页会议。" },
      { title: "清除不等于删除所有数据", description: "仅清当前账号已确认归属的本机分区；此前未登记的旧分区会在该账号下次访问对应工作区、核实归属后读取前清除。其他账号、另存文件、对方记录与系统密钥引用不受影响。" },
    ],
    installTitle: "安装和升级前请阅读",
    installIntro: "安装包未签名或未公证时会有安全风险。只从吉吉官方下载，核对正式发布的 SHA-256；校验不符、来源不明或系统判为危险时请勿打开。",
    macInstall: "Mac 首次打开：打开已核验的 DMG，将吉吉拖入“应用程序”后打开。若只是无法验证开发者的提示，核实来源与校验值且确认信任后，可按 Apple 官方指引，在系统设置的“隐私与安全性”中对本 App 单独确认“仍要打开”（仅系统和组织策略允许时）。不要关闭系统安全保护。",
    windowsInstall: "Windows 首次打开：下载并校验 EXE 后正常双击打开；若系统要求确认未知发布者，先核实来源和校验值。若系统阻止运行或提示风险，请停止，使用网页版或联系管理员，不关闭 SmartScreen。",
    androidInstall: "Android：仅使用正式 APK，保留 Play Protect。若安装被阻止或提示风险，请停止并使用网页版或联系管理员。",
    appleHelp: "Apple 安全打开指引",
    microsoftHelp: "Microsoft 安全保护说明",
    androidHelp: "Google Play Protect 说明",
    keychainTitle: "Mac 升级与钥匙串",
    keychain: "未来升级可能需要重新授权吉吉访问钥匙串，只有确认是系统针对可信吉吉 App 的授权提示时才允许。保留原钥匙串和本机密文，不要删除或重置密钥来尝试恢复；拒绝、超时或密钥缺失时，历史可能无法读取；密钥丢失时不能保证恢复。",
  },
  en: {
    currentRelease: "Current client version",
    timeFallback: "Enable JavaScript to display the release time in your device’s time zone.",
    checksumsTitle: "Checksums for all official installers",
    checksumsLink: "Download the SHA256SUMS.txt checksum list",
    deviceMatch: "Your device",
    unsupportedTitle: "Use Jiji in your browser",
    unsupportedIntro: "There is no matching installer for this device. Open the web app to sign in to your workspace.",
    appleIntro: "There is no iPhone or iPad app yet. Open the web app to sign in to your workspace.",
    badge: "Version 0.1.5",
    heading: "0.1.5 release notes",
    overview: "Explore what’s new in Jiji 0.1.5, known limitations, and what to know before installing or upgrading.",
    metadata: ["Release version", "Release time", "Installer and size for your device", "SHA-256 checksum"],
    noMatchingPackage: "No matching installer for this device",
    featuresTitle: "What’s new",
    limitsTitle: "Known limitations",
    features: [
      { title: "Encrypted local records and history search", description: "Once enabled, successfully saved private chat messages and file-transfer metadata are encrypted on this device. Search local history in the currently authorized private chat, not a cross-device backup." },
      { title: "File overview and conversation files", description: "See the name, size, time and status of file transfers confirmed complete on this device after the feature was enabled." },
      { title: "Conversation controls and online group chat", description: "Unread activity, explicit mark as read, pin and mute, plus experimental online text groups of 3–8 people including you." },
      { title: "Meeting home and pre-meeting checks", description: "Enter a meeting from the meeting home and check your own devices before joining. The experimental native Mac meeting shows actual connection states." },
      { title: "Clear this account’s local records", description: "Confirm twice in the account panel, stop active connections first, then clear records belonging to the signed-in account on this device." },
    ],
    limits: [
      { title: "Older chats cannot be recovered", description: "Version 0.1.4 and earlier public releases never saved chat history. Upgrading cannot recover those messages; records start with content successfully saved after the feature is enabled. Older clients cannot read the new encrypted records." },
      { title: "File and history scope", description: "The file overview shows metadata only: individual files cannot be opened or downloaded from it, and group files are unavailable. History search is limited to the current authorized private chat. Parallel text mode has no history search or file sidebar." },
      { title: "Online text groups (experimental)", description: "Each group has 3–8 people including you. Everyone must be online together with connections ready to send text. Offline members cannot receive messages and there is no later delivery. Successfully saved group text is encrypted locally only. This is not global presence; group attachments and calls are unavailable." },
      { title: "Very small windows", description: "In very small windows, you may need to scroll down or enlarge the window to see all file-transfer buttons." },
      { title: "Meeting platform differences", description: "Native meetings are currently limited to Mac clients with the experimental feature enabled. Other systems open meetings on the web." },
      { title: "Clearing does not delete everything", description: "Only confirmed local partitions for the signed-in account are cleared. Unregistered older partitions are cleared before reading when that account next visits the corresponding workspace and ownership is verified. Other accounts, separately saved files, recipients’ records and system key references are retained." },
    ],
    installTitle: "Before installing or upgrading",
    installIntro: "Unsigned or unnotarized installers carry security risks. Download only from Jiji’s official release and check the published SHA-256 checksum. Do not open a file if the checksum differs, the source is unclear or your system flags it as dangerous.",
    macInstall: "Mac, first launch: open the verified DMG, drag Jiji into Applications and open it. If the only warning is an unverified developer, verify the source and checksum and decide whether you trust the app. Apple describes a single-app Open Anyway confirmation in System Settings > Privacy & Security, if permitted by your system and organization. Do not turn off system protection.",
    windowsInstall: "Windows, first launch: double-click the downloaded EXE after verifying it. If asked about an unknown publisher, check its source and checksum first. If Windows blocks it or warns of a risk, stop, use the web app or contact your administrator; keep SmartScreen on.",
    androidInstall: "Android: use only the official APK and keep Play Protect on. If installation is blocked or flagged as risky, stop and use the web app or contact your administrator.",
    appleHelp: "Apple safe opening guidance",
    microsoftHelp: "Microsoft security guidance",
    androidHelp: "Google Play Protect guidance",
    keychainTitle: "Mac upgrades and Keychain",
    keychain: "A future upgrade may ask you to authorize Jiji to access Keychain again. Allow only a genuine system prompt for the trusted Jiji app. Keep the existing Keychain and encrypted records; do not delete or reset keys to try to recover history. Denial, a timeout or a missing key may leave history unreadable. Recovery cannot be guaranteed if the key is lost.",
  },
};
