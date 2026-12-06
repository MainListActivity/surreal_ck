/**
 * 共用组件（品牌、登录框、吉吉挂件、桌面客户端下载、产品示意图）的界面文案。
 * zh 逐字保持迁移前的线上文案；en 与之键一致，由类型保证不缺项。
 */
import type { Locale } from "./locales";
import type { ProductTone } from "../data/product";
import { desktopRelease } from "../data/desktop";

export interface BrandCopy {
  readonly name: string;
}

export interface LoginCopy {
  readonly dialogLabel: string;
  readonly close: string;
  readonly slow: string;
  readonly openInNewPage: string;
  readonly or: string;
  readonly retry: string;
  readonly successTitle: string;
  readonly successSub: string;
  readonly secure: string;
  readonly openExternal: string;
  readonly frameTitle: string;
}

export interface SupportCopy {
  readonly dialogLabel: string;
  readonly title: string;
  readonly close: string;
  readonly greeting: string;
  readonly contactLabel: string;
  readonly contactPlaceholder: string;
  readonly textLabel: string;
  readonly textPlaceholder: string;
  /** 告知处理方式：由人工团队查看，以及提交的数据范围。 */
  readonly privacyNote: string;
  readonly send: string;
  readonly sending: string;
  readonly launcher: string;
  readonly invalid: string;
  readonly network: string;
  readonly tooFrequent: string;
  readonly failed: string;
  /** 回执文案，{id} 替换为回执短号。 */
  readonly receipt: string;
}

export interface DownloadCopy {
  readonly eyebrow: string;
  readonly titlePrefix: string;
  readonly channel: string;
  readonly intro: string;
  readonly downloadButton: string;
  readonly webButton: string;
  readonly history: string;
  readonly platformsLabel: string;
  readonly platforms: ReadonlyArray<{ name: string; detail: string; status: string; asset?: string }>;
  readonly notes: ReadonlyArray<{ title: string; description: string }>;
}

export interface StageCopy {
  readonly label: string;
  readonly windowTitle: string;
  readonly members: readonly [string, string, string];
  readonly brand: string;
  readonly search: string;
  readonly navLabel: string;
  readonly navHome: string;
  readonly navActive: string;
  readonly navOther: string;
  readonly orgName: string;
  readonly orgInitial: string;
  readonly orgSub: string;
  readonly kicker: string;
  readonly bookTitle: string;
  readonly share: string;
  readonly views: readonly string[];
  readonly filter: string;
  readonly sort: string;
  readonly newRecord: string;
  readonly columns: readonly [string, string, string, string];
  readonly rows: ReadonlyArray<{ name: string; amount: string; status: string; owner: string; tone: ProductTone }>;
  readonly aiName: string;
  readonly aiContext: string;
  readonly aiPrompt: string;
  readonly aiAnswerTitle: string;
  readonly aiAnswerSub: string;
  readonly aiAction: string;
  readonly aiOpen: string;
}

export interface ChromeCopy {
  readonly brand: BrandCopy;
  readonly login: LoginCopy;
  readonly support: SupportCopy;
  readonly download: DownloadCopy;
  readonly stage: StageCopy;
}

const DESKTOP_ASSET = desktopRelease.macAsset;
const CHECKSUM_FILE = desktopRelease.checksumFile;

const zh = {
  brand: { name: "吉吉" },
  login: {
    dialogLabel: "登录吉吉",
    close: "关闭",
    slow: "加载较慢？",
    openInNewPage: "在新页面登录",
    or: "或",
    retry: "重试",
    successTitle: "登录成功",
    successSub: "正在进入工作空间…",
    secure: "由 ma_hono 安全认证",
    openExternal: "在新页面打开",
    frameTitle: "登录吉吉",
  },
  support: {
    dialogLabel: "吉吉客服",
    title: "吉吉客服 · 意见反馈",
    close: "关闭吉吉客服",
    greeting: "你好！我是吉吉客服。使用中遇到任何不便或有改进建议，直接发消息给我即可，研发团队会定期查看整理。",
    contactLabel: "联系方式（可选）",
    contactPlaceholder: "联系方式（微信/手机/邮箱，可选）",
    textLabel: "产品建议或问题反馈",
    textPlaceholder: "输入产品建议或问题反馈（回车发送，Shift+Enter 换行）",
    privacyNote: "仅提交你发送的消息与脱敏页面路径，不读取页面填报数据",
    send: "发送意见",
    sending: "发送中",
    launcher: "吉吉客服",
    invalid: "请输入 1 至 6000 字的意见，联系方式请勿超过 200 字。",
    network: "网络连接失败，请稍后重试",
    tooFrequent: "提交太频繁了，请稍后再试",
    failed: "提交失败，请稍后重试",
    receipt: "收到你的意见啦！我已转交产品研发团队定期整理，感谢你的反馈。回执短号：#{id}",
  },
  download: {
    eyebrow: "客户端下载",
    titlePrefix: "桌面客户端",
    channel: "测试版（Pre-release）",
    intro: "安装包只在官方 GitHub Release 发布，请勿从其他渠道获取。无需安装也可以直接在浏览器中使用网页版。",
    downloadButton: "前往 GitHub Release 下载",
    webButton: "使用网页版",
    history: "查看全部历史版本",
    platformsLabel: "支持平台",
    platforms: [
      { name: "macOS", detail: "Apple Silicon（M 系列芯片）", status: "测试版可下载", asset: DESKTOP_ASSET },
      { name: "macOS", detail: "Intel 芯片", status: "暂未发布" },
      { name: "Windows", detail: "x64", status: "暂未发布" },
      { name: "Linux", detail: "x86_64", status: "暂未发布" },
    ],
    notes: [
      {
        title: "版本状态",
        description: "当前为面向测试的预发布版本，需手动检查更新。企业登录、音视频设备与完整协作流程仍在验收中，正式业务请优先使用网页版。",
      },
      {
        title: "签名与校验",
        description: `安装包未经 Apple 公证。下载后请对照同一发布页的 ${CHECKSUM_FILE}，在终端执行 shasum -a 256 ${DESKTOP_ASSET}，结果一致再安装。`,
      },
      {
        title: "首次打开",
        description: "macOS 可能提示无法验证开发者并阻止启动；确认校验无误后，可在「系统设置 → 隐私与安全性」中选择「仍要打开」。",
      },
      {
        title: "运行环境",
        description: "需搭载 Apple Silicon 芯片的 Mac。Windows、Linux 与 Intel Mac 安装包尚未发布，相应系统与运行库要求将随正式版本一并公布。",
      },
    ],
  },
  stage: {
    label: "吉吉产品界面示意",
    windowTitle: "采购协同工作空间",
    members: ["林", "陈", "周"],
    brand: "吉吉",
    search: "搜索工作簿",
    navLabel: "产品界面示意导航",
    navHome: "首页",
    navActive: "采购订单台账",
    navOther: "到货对账",
    orgName: "启明制造",
    orgInitial: "林",
    orgSub: "采购工作区",
    kicker: "工作簿",
    bookTitle: "采购订单台账",
    share: "共享",
    views: ["表格", "看板", "画廊", "表单"],
    filter: "筛选",
    sort: "排序",
    newRecord: "＋ 新记录",
    columns: ["供应商", "订单金额", "交付状态", "负责人"],
    rows: [
      { name: "华远供应链", amount: "¥ 680,000", status: "待下单", owner: "林澈", tone: "sand" },
      { name: "北辰实业", amount: "¥ 1,240,000", status: "备货中", owner: "陈越", tone: "orange" },
      { name: "知行科技", amount: "¥ 420,000", status: "已到货", owner: "周宁", tone: "green" },
      { name: "合信商贸", amount: "¥ 298,000", status: "待补货", owner: "林澈", tone: "purple" },
    ],
    aiName: "吉吉 AI",
    aiContext: "理解当前工作簿",
    aiPrompt: "找出本周需要优先处理的订单，并说明原因。",
    aiAnswerTitle: "已找到 3 条高优先级记录",
    aiAnswerSub: "综合到货进度、金额与交付日期排序",
    aiAction: "已生成优先级视图",
    aiOpen: "打开视图 →",
  },
} as const satisfies ChromeCopy;

const en = {
  brand: { name: "Jiji" },
  login: {
    dialogLabel: "Sign in to Jiji",
    close: "Close",
    slow: "Taking a while?",
    openInNewPage: "Sign in on a new page",
    or: "or",
    retry: "Retry",
    successTitle: "Signed in",
    successSub: "Opening your workspace…",
    secure: "Secured by ma_hono",
    openExternal: "Open in a new page",
    frameTitle: "Sign in to Jiji",
  },
  support: {
    dialogLabel: "Jiji Support",
    title: "Jiji Support · Feedback",
    close: "Close Jiji Support",
    greeting: "Hi! Send us any problem or suggestion here. Messages are read by our product team — this is not an automated chat.",
    contactLabel: "Contact (optional)",
    contactPlaceholder: "Email or phone (optional)",
    textLabel: "Feedback or question",
    textPlaceholder: "Type your feedback (Enter to send, Shift+Enter for a new line)",
    privacyNote: "We only receive your message and a redacted page path — never what you typed into the page.",
    send: "Send",
    sending: "Sending",
    launcher: "Jiji Support",
    invalid: "Please enter 1–6,000 characters; contact details must be under 200 characters.",
    network: "Network error. Please try again later.",
    tooFrequent: "Too many messages. Please wait a moment and try again.",
    failed: "Could not send. Please try again later.",
    receipt: "Thanks — your message has been passed to our product team. Reference: #{id}",
  },
  download: {
    eyebrow: "Desktop app",
    titlePrefix: "Desktop app",
    channel: "Pre-release",
    intro: "Installers are published only on our official GitHub Releases page. You can also use Jiji in the browser without installing anything.",
    downloadButton: "Download from GitHub Releases",
    webButton: "Use the web app",
    history: "All releases",
    platformsLabel: "Supported platforms",
    platforms: [
      { name: "macOS", detail: "Apple Silicon (M-series)", status: "Pre-release available", asset: DESKTOP_ASSET },
      { name: "macOS", detail: "Intel", status: "Not yet released" },
      { name: "Windows", detail: "x64", status: "Not yet released" },
      { name: "Linux", detail: "x86_64", status: "Not yet released" },
    ],
    notes: [
      {
        title: "Release status",
        description: "This is a pre-release for testing; check for updates manually. Enterprise sign-in, audio/video devices and full collaboration are still being validated, so please use the web app for production work.",
      },
      {
        title: "Signature and checksum",
        description: `The installer is not notarized by Apple. After downloading, compare it with ${CHECKSUM_FILE} on the same release page by running shasum -a 256 ${DESKTOP_ASSET}, and install only if the values match.`,
      },
      {
        title: "First launch",
        description: "macOS may say it cannot verify the developer. After verifying the checksum, choose “Open Anyway” in System Settings → Privacy & Security.",
      },
      {
        title: "Requirements",
        description: "Requires a Mac with Apple Silicon. Windows, Linux and Intel Mac builds are not released yet; their requirements will be published with the stable release.",
      },
    ],
  },
  stage: {
    label: "Illustration of a Jiji workspace using sample data",
    windowTitle: "Procurement workspace",
    members: ["A", "M", "J"],
    brand: "Jiji",
    search: "Search workbooks",
    navLabel: "Product preview navigation",
    navHome: "Home",
    navActive: "Purchase orders",
    navOther: "Receiving & reconciliation",
    orgName: "Northwind Manufacturing",
    orgInitial: "A",
    orgSub: "Procurement",
    kicker: "Workbook",
    bookTitle: "Purchase orders",
    share: "Share",
    views: ["Grid", "Kanban", "Gallery", "Form"],
    filter: "Filter",
    sort: "Sort",
    newRecord: "+ New record",
    columns: ["Supplier", "Order total", "Status", "Owner"],
    rows: [
      { name: "Harbor Supply Co.", amount: "$ 98,000", status: "To order", owner: "Alex", tone: "sand" },
      { name: "Northstar Industries", amount: "$ 176,000", status: "Preparing", owner: "Maya", tone: "orange" },
      { name: "Clearpath Tech", amount: "$ 61,000", status: "Received", owner: "Jordan", tone: "green" },
      { name: "Summit Trading", amount: "$ 43,000", status: "Restock", owner: "Alex", tone: "purple" },
    ],
    aiName: "Jiji AI",
    aiContext: "Reads this workbook",
    aiPrompt: "Which orders need attention this week, and why?",
    aiAnswerTitle: "Found 3 high-priority records",
    aiAnswerSub: "Suggested for review based on receiving progress, amount and due date",
    aiAction: "Follow-up draft",
    aiOpen: "Review draft →",
  },
} as const satisfies ChromeCopy;

export const chromeCopy: Readonly<Record<Locale, ChromeCopy>> = { zh, en };
