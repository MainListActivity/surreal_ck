/**
 * 首页文案。zh 逐字保持迁移前的线上首页；en 面向全球（首站美国），按“早期体验”如实定位：
 * Web 已提供部分英文化界面。宣传口径见 docs/sales/seed-law-firm-capabilities.md。
 */
import type { Locale } from "./locales";
import type { ProductIcon, ProductTone } from "../data/product";
import { helpPaths, helpTitle } from "./help";
import { bankruptcyPaths } from "../data/bankruptcy";

export interface HomeCopy {
  readonly meta: { readonly title: string; readonly description: string };
  readonly header: {
    readonly homeLabel: string;
    readonly navLabel: string;
    readonly login: string;
    readonly cta: string;
    readonly openNav: string;
    readonly mobileNavLabel: string;
    readonly mobileCta: string;
  };
  readonly navigation: ReadonlyArray<{ label: string; href: string; featured?: boolean }>;
  readonly hero: {
    readonly badge: string;
    readonly titleLabel: string;
    readonly titleLines: readonly [string, string, string];
    readonly leadLines: readonly [string, string];
    readonly primary: { readonly label: string; readonly href: string | null };
    readonly secondary: string;
    readonly notesLabel: string;
    readonly notes: readonly [string, string, string];
    /** 早期体验说明（如应用界面语言），有值时显示在要点下方。 */
    readonly notice?: string;
  };
  readonly signal: {
    readonly label: string;
    readonly live: string;
    readonly syncing: string;
    readonly metric: string;
    readonly delta: string;
    readonly analyzed: string;
    readonly updated: string;
    readonly cursorOne: readonly [string, string];
    readonly cursorTwo: readonly [string, string];
  };
  readonly stageCaption: { readonly productView: string; readonly scrollExplore: string };
  readonly premise: { readonly eyebrow: string; readonly titleLines: readonly [string, string]; readonly paragraphs: readonly [string, string] };
  readonly capabilities: {
    readonly eyebrow: string;
    readonly title: string;
    readonly lead: string;
    readonly cards: ReadonlyArray<{ icon: ProductIcon; eyebrow: string; title: string; description: string }>;
  };
  readonly showcase: {
    readonly eyebrow: string;
    readonly title: string;
    readonly views: {
      readonly label: string;
      readonly titleLines: readonly [string, string];
      readonly body: string;
      readonly demoLabel: string;
      readonly boardTitle: string;
      readonly grid: string;
      readonly kanban: string;
      readonly columns: ReadonlyArray<{ tone: "sand" | "orange" | "green"; title: string; count: number; cards: ReadonlyArray<{ title: string; meta?: string }>; addLabel?: string }>;
    };
    readonly ai: { readonly label: string; readonly titleLines: readonly [string, string]; readonly body: string; readonly prompt: string; readonly working: string };
    readonly dashboard: {
      readonly label: string;
      readonly title: string;
      readonly body: string;
      readonly demoLabel: string;
      readonly metricLabel: string;
      readonly metric: string;
      readonly delta: string;
      readonly axis: readonly [string, string, string, string];
      readonly days: readonly [string, string, string, string, string, string, string];
    };
    readonly research: {
      readonly label: string;
      readonly title: string;
      readonly body: string;
      readonly docName: string;
      readonly docMeta: string;
      readonly recordTag: string;
      readonly fields: readonly [{ label: string; value: string }, { label: string; value: string }];
    };
  };
  readonly templates: {
    readonly eyebrow: string;
    readonly titleLines: readonly [string, string];
    readonly lead: string;
    readonly loginNote: string;
    readonly browseAll: string;
    readonly featured?: { readonly name: string; readonly meta: string; readonly href: string; readonly badge: string; readonly tag: string; readonly noLogin: string };
    readonly cards: ReadonlyArray<{ number: string; name: string; meta: string; tone: ProductTone }>;
    readonly requiresLogin: string;
  };
  readonly workflow: {
    readonly eyebrow: string;
    readonly title: string;
    readonly lead: string;
    readonly steps: ReadonlyArray<{ number: string; title: string; description: string }>;
  };
  readonly security: {
    readonly eyebrow: string;
    readonly titleLines: readonly [string, string];
    readonly body: string;
    readonly points: readonly [string, string, string];
    readonly visualLabel: string;
    readonly core: string;
    readonly databaseLabel: string;
    readonly roles: readonly [
      { readonly mark: string; readonly title: string; readonly sub: string },
      { readonly mark: string; readonly title: string; readonly sub: string },
      { readonly title: string; readonly sub: string },
    ];
  };
  /** 私有云版介绍；只在有值的语言显示。 */
  readonly privateCloud?: {
    readonly eyebrow: string;
    readonly status: string;
    readonly title: string;
    readonly lead: string;
    readonly points: ReadonlyArray<{ title: string; description: string }>;
    readonly clouds: string;
    readonly cta: { readonly label: string; readonly href: string };
  };
  readonly final: { readonly kicker: string; readonly titleLines: readonly [string, string]; readonly cta: { readonly label: string; readonly href: string } };
  readonly footer: {
    readonly tagline: string;
    readonly navLabel: string;
    readonly workflowLink: string;
    readonly legalLinks: ReadonlyArray<{ label: string; href: string }>;
    readonly operatorLink: string;
    readonly enter: string;
    readonly copyright: string;
    readonly motto: string;
    readonly languageLink: { readonly label: string; readonly href: string; readonly lang: string };
  };
}

const zh = {
  meta: {
    title: "吉吉｜AI 原生的数据工作空间",
    description: "从一张表开始，让数据、协作与 AI 在同一个工作空间里自然生长。",
  },
  header: {
    homeLabel: "吉吉首页",
    navLabel: "主导航",
    login: "登录",
    cta: "开始使用",
    openNav: "打开导航",
    mobileNavLabel: "移动端导航",
    mobileCta: "进入工作空间",
  },
  navigation: [
    { label: "产品能力", href: "#capabilities" },
    { label: "行业模板", href: "#templates" },
    { label: "破产债权管理", href: "/zh/bankruptcy/", featured: true },
    { label: "安全与权限", href: "#security" },
    { label: "客户端下载", href: "#download" },
    { label: helpTitle.zh, href: helpPaths.zh },
  ],
  hero: {
    badge: "AI 原生的数据工作空间",
    titleLabel: "工作不该困在表里，让数据自己向前走",
    titleLines: ["工作不该", "困在表里。", "让数据自己向前走"],
    leadLines: ["一张表，是数据库、协作现场，也是 AI 的工作上下文。", "吉吉让信息不只被记录，而是持续形成判断与下一步。"],
    primary: { label: "进入工作空间", href: null },
    secondary: "探索产品能力",
    notesLabel: "产品特点",
    notes: ["实时数据底座", "多人协作", "上下文 AI"],
  },
  signal: {
    label: "实时工作状态示意",
    live: "实时工作区",
    syncing: "同步中",
    metric: "本周业务推进率",
    delta: "↑ 12.4%",
    analyzed: "126 条记录已分析",
    updated: "刚刚更新",
    cursorOne: ["林", "正在编辑"],
    cursorTwo: ["AI", "已生成视图"],
  },
  stageCaption: {
    productView: "01 / 产品界面",
    scrollExplore: "向下滚动探索",
  },
  premise: {
    eyebrow: "一个事实源，多种工作方式",
    titleLines: ["不是给表格增加功能，", "而是让工作重新围绕数据组织。"],
    paragraphs: [
      "团队真正需要的不是更多散落的工具，而是一份随时准确、人人都能理解、可以继续行动的数据。",
      "吉吉保留表格的直觉，把结构、关联、权限和智能藏在背后，让复杂工作仍然简单。",
    ],
  },
  capabilities: {
    eyebrow: "产品能力",
    title: "熟悉的开始，更深的可能",
    lead: "每一项能力都围绕同一个目标：让团队更快地从信息走向结论。",
    cards: [
      { icon: "database", eyebrow: "结构化数据", title: "表格的直觉，数据库的底气", description: "字段、关联与权限自然形成结构，数据越多，工作越清晰。" },
      { icon: "layout", eyebrow: "灵活工作视图", title: "同一份数据，多种工作方式", description: "表格、看板、画廊和表单随时切换，让每个角色都能快速上手。" },
      { icon: "sparkles", eyebrow: "AI 原生协作", title: "让 AI 参与真实工作", description: "AI 理解当前工作空间，在数据上下文中生成洞察、视图和下一步动作。" },
    ],
  },
  showcase: {
    eyebrow: "从不同角度看见工作",
    title: "一份数据，服务每一种角色",
    views: {
      label: "多视图协作",
      titleLines: ["负责人看进度，管理者看全局，", "数据仍然只有一份。"],
      body: "在表格、看板、画廊与表单之间自由切换，每个人都用适合自己的方式完成工作。",
      demoLabel: "看板视图示意",
      boardTitle: "破产案件表决进度",
      grid: "表格",
      kanban: "看板",
      columns: [
        { tone: "sand", title: "待核验", count: 8, cards: [{ title: "青岚贸易（虚构）", meta: "债权申报 · 林澈" }, { title: "远川实业（虚构）", meta: "待补充材料" }] },
        { tone: "orange", title: "审查中", count: 5, cards: [{ title: "星河设备（虚构）", meta: "金额待核定" }, { title: "澄明物流（虚构）", meta: "今日更新" }] },
        { tone: "green", title: "已表决", count: 24, cards: [{ title: "云杉科技（虚构）", meta: "回执已归档" }], addLabel: "+ 新建记录" },
      ],
    },
    ai: {
      label: "吉吉 AI",
      titleLines: ["把问题说出来，", "让答案回到工作里。"],
      body: "AI 会理解当前工作簿、筛选条件与记录关联，不只回答问题，还能生成视图、图表与下一步动作。",
      prompt: "“汇总待核验债权，列出会议表决前需要补正的材料。”",
      working: "正在分析 126 条申报记录",
    },
    dashboard: {
      label: "实时仪表盘",
      title: "数字变化，结论同步更新",
      body: "无需维护另一份报表，图表始终基于最新数据。",
      demoLabel: "仪表盘图表示意",
      metricLabel: "已核定债权额",
      metric: "¥12.84M",
      delta: "较上次核对 +8.2%",
      axis: ["12M", "8M", "4M", "0"],
      days: ["周一", "周二", "周三", "周四", "周五", "周六", "今日"],
    },
    research: {
      label: "资料与记录关联",
      title: "结论有出处，材料有归属",
      body: "把研究资料、证据与业务记录连接起来，随时追溯判断依据。",
      docName: "债权申报附件.pdf",
      docMeta: "12 页 · 已提取",
      recordTag: "记录",
      fields: [{ label: "债权人", value: "青岚贸易（虚构）" }, { label: "申报金额", value: "¥ 680,000" }],
    },
  },
  templates: {
    eyebrow: "行业模板",
    titleLines: ["从行业经验开始，", "不必从空白表格开始。"],
    lead: "字段、视图和工作流程已经按实际场景组织好。选择模板，导入资料，然后按照团队习惯继续调整。",
    loginNote: "模板需在工作空间内创建：请先注册或登录吉吉账号，点击模板会打开登录窗口。",
    browseAll: "登录后浏览全部模板",
    featured: { name: "破产债权管理", meta: "债权人表 · 债权申报 · AI 逐项核对 · 法律研究", href: "/zh/bankruptcy/", badge: "专题介绍", tag: "专题", noLogin: "无需登录" },
    cards: [
      { number: "01", name: "采购与供应商管理", meta: "订单跟踪 · 到货验收 · 对账结算", tone: "green" },
      { number: "02", name: "项目交付管理", meta: "任务进度 · 团队协作 · 风险跟踪", tone: "orange" },
      { number: "03", name: "客户与线索管理", meta: "客户档案 · 跟进记录 · 转化分析", tone: "purple" },
      { number: "04", name: "研究资料库", meta: "文档归档 · 重点摘录 · 关联记录", tone: "sand" },
    ],
    requiresLogin: "登录后使用",
  },
  workflow: {
    eyebrow: "工作方式",
    title: "三步，把信息变成团队能力",
    lead: "吉吉不要求团队改变熟悉的工作习惯，只把每一步连接得更自然。",
    steps: [
      { number: "01", title: "导入已有资料", description: "Excel、CSV 或文档都能快速进入工作空间，保留团队已有的积累。" },
      { number: "02", title: "邀请团队一起工作", description: "按角色分享工作簿，实时协作、评论和更新，不再来回传递文件。" },
      { number: "03", title: "让 AI 继续推进", description: "从数据中提炼结论、生成视图，把重复整理变成可以复用的工作流。" },
    ],
  },
  security: {
    eyebrow: "数据安全",
    titleLines: ["权限不是页面上的开关，", "而是数据本身的边界。"],
    body: "每个工作区拥有独立数据库边界。成员权限、实时查询与数据操作由数据库统一执行，结构管理只对管理员开放。",
    points: ["工作区数据库天然隔离", "角色与数据权限统一约束", "所有操作保留真实身份归因"],
    visualLabel: "权限结构示意",
    core: "独立数据边界",
    databaseLabel: "工作区数据库",
    roles: [
      { mark: "管", title: "管理员", sub: "结构 + 数据" },
      { mark: "员", title: "团队成员", sub: "按权限协作" },
      { title: "AI 助手", sub: "沿用当前身份" },
    ],
  },
  final: {
    kicker: "从一张熟悉的表格开始",
    titleLines: ["让团队的数据，", "自己长出答案。"],
    cta: { label: "申请机构试用", href: "/zh/trial/" },
  },
  footer: {
    tagline: "AI 原生的数据工作空间",
    navLabel: "页脚导航",
    workflowLink: "工作方式",
    legalLinks: [
      { label: "隐私政策", href: "/zh/privacy/" },
      { label: "用户协议", href: "/zh/terms/" },
      { label: "价格", href: "/zh/pricing/" },
    ],
    enter: "进入工作空间",
    copyright: "吉吉 Workspace",
    operatorLink: "运营主体与联系方式",
    motto: "让数据自然生长",
    languageLink: { label: "English", href: "/?lang=en", lang: "en" },
  },
} as const satisfies HomeCopy;

const en = {
  meta: {
    title: "Jiji Workspace | A shared data workspace for law firms",
    description: "Organize records in linked tables, collaborate in shared workbooks, and use AI to draft summaries for review. Request early access for your firm.",
  },
  header: {
    homeLabel: "Jiji home",
    navLabel: "Main navigation",
    login: "Sign in",
    cta: "Request early access",
    openNav: "Open navigation",
    mobileNavLabel: "Mobile navigation",
    mobileCta: "Request early access",
  },
  navigation: [
    { label: "Capabilities", href: "#capabilities" },
    { label: "Private Cloud", href: "#private-cloud", featured: true },
    { label: "Bankruptcy claims", href: bankruptcyPaths.en },
    { label: "Security", href: "#security" },
    { label: "Pricing", href: "/pricing/" },
    { label: "Download", href: "#download" },
    { label: helpTitle.en, href: helpPaths.en },
  ],
  hero: {
    badge: "AI-native data workspace",
    titleLabel: "Work shouldn't be stuck in spreadsheets. Let your data move forward.",
    titleLines: ["Work shouldn't be", "stuck in spreadsheets.", "Let your data move forward."],
    leadLines: ["Organize your records in database-backed tables and work on them together.", "Ask AI questions about your workbook and review its suggestions before acting."],
    primary: { label: "Request early access", href: "/early-access/" },
    secondary: "Explore capabilities",
    notesLabel: "Highlights",
    notes: ["A real database underneath", "Live collaboration", "Context-aware AI"],
    notice: "Early access: the web app has an English setting. Some workflows and content still appear in Chinese.",
  },
  signal: {
    label: "Illustrative workspace preview",
    live: "WORKSPACE PREVIEW",
    syncing: "Sample data",
    metric: "Weekly progress",
    delta: "↑ 12.4%",
    analyzed: "126 records analyzed",
    updated: "Illustrative results",
    cursorOne: ["A", "Editing"],
    cursorTwo: ["AI", "Suggestion ready"],
  },
  stageCaption: {
    productView: "01 / PRODUCT VIEW",
    scrollExplore: "SCROLL TO EXPLORE",
  },
  premise: {
    eyebrow: "One source of truth, many ways to work",
    titleLines: ["Not more spreadsheet features —", "work organized around your data."],
    paragraphs: [
      "Give your team a shared place to maintain records and review changes as they happen.",
      "Edit in a grid, link related records, and look up the information you can access from the same workspace.",
    ],
  },
  capabilities: {
    eyebrow: "Capabilities",
    title: "A familiar start, with more underneath",
    lead: "Every capability serves one goal: getting your team from information to a conclusion faster.",
    cards: [
      { icon: "database", eyebrow: "Structured data", title: "Spreadsheet feel, database strength", description: "Work in tables with typed fields and links to related records. Workspace roles govern who can change the structure." },
      { icon: "layout", eyebrow: "Flexible views", title: "One dataset, many ways to work", description: "Switch between grid, kanban, gallery and form so every role can get going quickly." },
      { icon: "sparkles", eyebrow: "AI in your workflow", title: "AI that works on your records", description: "Ask the assistant to look up and summarize workbook records you can access. Review the results before using them." },
    ],
  },
  showcase: {
    eyebrow: "See the work from every angle",
    title: "One dataset, serving every role",
    views: {
      label: "Multiple views",
      titleLines: ["Owners track progress, leaders see the whole picture —", "and there is still only one copy of the data."],
      body: "Move freely between grid, kanban, gallery and form views, so everyone works the way that suits them.",
      demoLabel: "Kanban view preview",
      boardTitle: "Bankruptcy case voting",
      grid: "Grid",
      kanban: "Kanban",
      columns: [
        { tone: "sand", title: "To verify", count: 8, cards: [{ title: "Fictional Harbor Trade", meta: "Claim filing · Alex" }, { title: "Fictional Summit Works", meta: "Evidence pending" }] },
        { tone: "orange", title: "Under review", count: 5, cards: [{ title: "Fictional Northstar", meta: "Amount pending" }, { title: "Fictional Cedar Logistics", meta: "Updated today" }] },
        { tone: "green", title: "Voted", count: 24, cards: [{ title: "Fictional Cloud Tech", meta: "Receipt archived" }], addLabel: "+ Add record" },
      ],
    },
    ai: {
      label: "Jiji AI",
      titleLines: ["Ask in plain language.", "Review the answer in context."],
      body: "Ask questions about workbook records and draft summaries or next steps. In enabled workspaces, preview suggested edits and dashboard drafts before confirming.",
      prompt: "“Summarize claims awaiting review and list evidence needed before the meeting vote.”",
      working: "Analyzing 126 claim records",
    },
    dashboard: {
      label: "Workbook dashboards",
      title: "Build charts from your workbook",
      body: "Use workbook records to create charts. Refresh the dashboard to rerun its queries.",
      demoLabel: "Dashboard chart preview",
      metricLabel: "Verified claim amount",
      metric: "$1.78M",
      delta: "+8.2% vs last review",
      axis: ["1.8M", "1.2M", "0.6M", "0"],
      days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Today"],
    },
    research: {
      label: "Supporting documents",
      title: "Review evidence alongside a claim",
      body: "In the creditor workflow, a reviewer can open attachments submitted with a claim.",
      docName: "Claim filing attachment.pdf",
      docMeta: "Claim attachment",
      recordTag: "Record",
      fields: [{ label: "Creditor", value: "Fictional Harbor Trade" }, { label: "Claimed amount", value: "$ 98,000" }],
    },
  },
  templates: {
    eyebrow: "Templates",
    titleLines: ["Start with a workbook template", "available in your workspace."],
    lead: "Administrators can create a workbook from an available template, then adapt it before importing records. The options depend on the template packs enabled for your workspace.",
    loginNote: "Sign in and choose Create from template on the workspace home page. The legal starter pack includes these examples.",
    browseAll: "Sign in to your workspace",
    cards: [
      { number: "01", name: "Case management", meta: "Case register", tone: "green" },
      { number: "02", name: "Entity tracking", meta: "People, organizations and relationships", tone: "orange" },
      { number: "03", name: "Compliance", meta: "Compliance matters and risk tracking", tone: "purple" },
      { number: "04", name: "Due diligence", meta: "Checklists and supporting materials", tone: "sand" },
    ],
    requiresLogin: "Sign-in required",
  },
  workflow: {
    eyebrow: "How it works",
    title: "Three steps from information to team capability",
    lead: "Jiji doesn't ask your team to change how it works. It connects each step more naturally.",
    steps: [
      { number: "01", title: "Bring in what you have", description: "Import Excel or CSV files and review how their columns map to your workbook before confirming." },
      { number: "02", title: "Invite your team", description: "Workspace administrators invite members by role. Members can edit shared data according to table permissions." },
      { number: "03", title: "Review AI suggestions", description: "Use the assistant to summarize records and suggest follow-up tasks. Your team checks the results and confirms any proposed edits." },
    ],
  },
  security: {
    eyebrow: "Security",
    titleLines: ["Permissions aren't a switch on a page —", "they're a boundary in the data itself."],
    body: "Each workspace has its own database boundary. Member permissions, live queries and data changes are enforced by the database, and only admins can change the structure.",
    points: ["Each workspace has its own database", "Table access follows workspace permissions", "AI suggestions respect the current user's data access"],
    visualLabel: "Permission model preview",
    core: "Isolated data boundary",
    databaseLabel: "Workspace DB",
    roles: [
      { mark: "A", title: "Admin", sub: "Structure + data" },
      { mark: "M", title: "Member", sub: "Works within permissions" },
      { title: "AI assistant", sub: "Acts as the current user" },
    ],
  },
  privateCloud: {
    eyebrow: "Private Cloud",
    status: "Early access · assisted setup",
    title: "Explore running Jiji on a server you provide.",
    lead: "Request a review of your firm's setup for assisted Private Cloud deployment. We confirm the supported server, identity and model services, data location and backup responsibilities with you before delivery.",
    points: [
      { title: "Bring your own Linux server", description: "We can demonstrate an assisted installation over SSH on a fresh Ubuntu 24.04 server." },
      { title: "Plan your account setup", description: "Our team prepares a separate sign-in tenant and helps set up the first workspace administrator." },
      { title: "Review where your data goes", description: "Confirm which services will handle workspace data and AI requests as part of the deployment review." },
    ],
    clouds: "Automated provisioning in customer cloud accounts is still under evaluation.",
    cta: { label: "Join the Private Cloud early-access list", href: "/early-access/" },
  },
  final: {
    kicker: "Start from a table you already know",
    titleLines: ["Let your team's data", "reveal the answers."],
    cta: { label: "Request early access", href: "/early-access/" },
  },
  footer: {
    tagline: "The AI-native data workspace",
    navLabel: "Footer navigation",
    workflowLink: "How it works",
    legalLinks: [
      { label: "Pricing", href: "/pricing/" },
      { label: "Privacy Policy", href: "/legal/privacy/" },
      { label: "Terms of Service", href: "/legal/terms/" },
      { label: "Refund Policy", href: "/legal/refunds/" },
    ],
    enter: "Sign in",
    copyright: "Jiji Workspace",
    operatorLink: "Operator and contact",
    motto: "Let your data grow",
    languageLink: { label: "中文", href: "/zh/", lang: "zh-Hans" },
  },
} as const satisfies HomeCopy;

export const homeCopy: Readonly<Record<Locale, HomeCopy>> = { zh, en };
