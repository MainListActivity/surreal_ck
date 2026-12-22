import type { Locale } from "./locales";
import { trialOffer } from "./trial";

type Localized = Readonly<Record<Locale, string>>;

interface HelpArticle {
  readonly title: Localized;
  readonly body: Localized;
}

interface HelpTopic {
  readonly id: string;
  readonly title: Localized;
  readonly articles: readonly HelpArticle[];
  readonly links?: readonly { label: Localized; href: string | Localized }[];
}

export const helpPaths = { en: "/help/", zh: "/zh/help/" } as const satisfies Localized;
export const helpTitle = { en: "Help Center", zh: "帮助中心" } as const satisfies Localized;
export const helpUi = {
  en: {
    description: "How to set up a Jiji workspace, import and export records, work with external collaborators, and manage your service.",
    intro: "Find the steps for your workspace. Available actions depend on your role and the features enabled for your organization.",
    openWorkspace: "Sign in to Jiji",
    otherLanguage: "简体中文",
    contents: "On this page",
    faq: "Frequently asked questions",
  },
  zh: {
    description: "了解如何设置吉吉工作区、导入导出记录、与外部协作者配合以及管理服务。",
    intro: "在这里查找工作区的操作步骤。可用操作取决于你的角色，以及机构已启用的功能。",
    openWorkspace: "登录吉吉",
    otherLanguage: "English",
    contents: "本页目录",
    faq: "常见问题",
  },
} as const satisfies Readonly<Record<Locale, Record<string, string>>>;

// 两种文案共用路径和章节锚点。每节的依据供维护者复核，能力范围见 PR #450。
export const helpTopics: readonly HelpTopic[] = [
  {
    // 试点手册 docs/runbooks/pilot-production-acceptance.md、.scratch/workspace-settings/issues/01-settings-screen-and-members.md、web/src/lib/create-entry.ts。
    id: "getting-started",
    title: { en: "Getting started", zh: "入门" },
    articles: [
      {
        title: { en: "Set up your account and sign in", zh: "开通账号并登录" },
        body: {
          en: `Request early access for your firm. ${trialOffer.en} Before starting, check the limits shown for your workspace and the AI credits shared by your team. If you’ve been invited, ask your inviter for setup instructions and sign in with the email address they added.`,
          zh: `请先提交机构试用申请。${trialOffer.zh}开始前请核对页面显示的工作区容量和团队共享 AI 额度。如果已获邀请，请向邀请人确认开通方式，并用对方登记的邮箱登录。`,
        },
      },
      {
        title: { en: "Choose or create a workspace", zh: "选择或新建工作区" },
        body: {
          en: "Use the workspace switcher to enter an existing workspace. If you see “New workspace,” select it, enter a workspace name and the identifier used in its URL, and create the workspace.",
          zh: "从工作区切换器进入已有工作区。如果看到「新建工作区」，点击后填写名称及用于网址的标识，再创建工作区。",
        },
      },
      {
        title: { en: "Invite your team", zh: "邀请团队成员" },
        body: {
          en: "As an administrator, open “Invite collaborators,” enter the email and choose a role. Tell the invitee to sign in with that same email. The one-time link shown after the invite is valid for 24 hours, works only for that email, and becomes invalid after use or revocation. Copy it before closing the dialog and share it privately with that person because the dialog does not provide a later retrieval button. If the email does not arrive, issue a new invitation from “Invite collaborators” when the member row allows it; otherwise contact the workspace administrator or Jiji Support. The invitee can also sign in first and open the workspace switcher. For an existing account, use “Workspace settings” → “Members.”",
          zh: "管理员打开「邀请协作者」，填写邮箱并选择角色。请受邀人使用同一个邮箱登录。邀请后显示的一次性链接有效期为 24 小时，仅该邮箱可用，使用或撤销后失效。请在关闭对话框前复制链接，因为关闭后没有再次取回链接的按钮。收不到邮件时，若成员行允许，可从「邀请协作者」重新签发；否则联系工作区管理员或吉吉客服，把链接私下发给受邀人本人。也可以让对方先登录，再从工作区切换器查看邀请。已有账号可从「工作区设置」→「成员管理」添加。",
        },
      },
    ],
    links: [{ label: { en: "Request early access", zh: "申请机构试用" }, href: { en: "/early-access/", zh: "/zh/trial/" } }],
  },
  {
    // .scratch/claims-vertical/issues/04-excel-import.md、.scratch/lawyer-team-data-operations/issues/01-import-batch-recovery.md、web/src/lib/workbook-csv-export.test.ts。
    id: "workbooks",
    title: { en: "Workbooks, imports, and exports", zh: "工作簿与导入导出" },
    articles: [
      {
        title: { en: "Create or open a workbook", zh: "新建或打开工作簿" },
        body: {
          en: "Open an existing workbook from the workspace home page. Administrators can also start with “Blank workbook” or “Create from template” and choose an available template.",
          zh: "从工作区首页打开已有工作簿。管理员也可点击「空白工作簿」，或点击「从模板创建」并选用当前可用的模板。",
        },
      },
      {
        title: { en: "Import CSV or Excel", zh: "导入 CSV 或 Excel" },
        body: {
          en: "Use “Import file” on the home page to start a new workbook, or in the editor to add records to an existing table. Choose a CSV, .xls, or .xlsx file and review the sheets, field mapping, and data types before confirming. Imports append records to existing tables. If rows are rejected, use the reported row numbers and reasons to fix and retry those rows.",
          zh: "在首页点「导入文件」可创建新工作簿，在编辑器点「导入文件」可向已有数据表添加记录。选择 CSV、.xls 或 .xlsx 文件，确认前核对工作表、字段映射和数据类型。导入会向已有数据表追加记录。若有拒绝行，可按报告中的行号和原因修正后单独重导。",
        },
      },
      {
        title: { en: "Download a workbook as CSV", zh: "将工作簿导出为 CSV" },
        body: {
          en: "In the workbook editor, open the menu on the right of the toolbar and choose “Export CSV.” You’ll get one CSV file per table you can read. Excel can open these files.",
          zh: "在工作簿编辑器中，打开顶栏右侧菜单，选择「导出为 CSV」。每张你可读取的数据表会生成一个 CSV 文件，可用 Excel 打开。",
        },
      },
    ],
  },
  {
    // web/src/features/case/CaseWorkbenchScreen.svelte、ClaimsTokenDialog.svelte 与 ClaimsReconcileDialog.svelte，.scratch/external-collaborator-portal/issues/04–07。
    id: "collaborator-portal",
    title: { en: "External collaborator portal", zh: "外部协作者门户" },
    articles: [
      {
        title: { en: "Issue links from the creditor roster", zh: "按债权人名册签发链接" },
        body: {
          en: "Only a workspace administrator can see “Case handling.” Open it and import the creditor roster as XLSX or UTF-8 CSV. The roster requires Name and Unique ID. Review the column mapping and row errors, then open “Submission links,” select recipients, and issue links. Save the batch CSV when it downloads and send each creditor their own link privately. Jiji does not send these filing links for you. If “Case handling” is missing, the bankruptcy template or your role is not enabled, so ask a workspace administrator rather than looking for a public link.",
          zh: "只有工作区管理员能看到「案件办理」。进入后用 XLSX 或 UTF-8 CSV 导入债权人名册，必填列是「名称」和「唯一识别码」。确认列映射并处理行号错误后，打开「填报链接」选中债权人并签发。批量签发后保存下载的 CSV，再把每人的专属链接私下逐一发送。吉吉不会代替管理员发送申报链接。如果看不到「案件办理」，说明破产模板或你的角色尚未启用，请联系工作区管理员，不要寻找公开链接。",
        },
      },
      {
        // web/src/lib/claims-excel-import.ts（ROSTER_EXPECTED_HEADERS、validateRosterRows、inferSubjectType）、shared/sql/workspace-template/050-claims-reconciliation.surql、web/src/components/ClaimsImportDialog.svelte、docs/claims-reconciliation/excel-templates.md。
        title: { en: "Fill in the Unique ID and optional roster columns", zh: "填写「唯一识别码」与名册选填列" },
        body: {
          en: "“Unique ID” is the identifier the creditor later enters, together with the roster name, to verify identity from the filing link, so use the same value the creditor knows. The template's example rows use a unified social credit code for an organization and an 18-digit resident ID number for an individual. Import does not run an ID or credit-code checksum: any non-empty value is accepted, up to 128 characters. The value must be unique: a row whose ID repeats an earlier row in the same file, or matches a row already in the roster, is rejected with its row number. If the ID column was stored as a number or in scientific notation and may have lost digits, that row is rejected, so set the column to text before exporting. Besides the two required columns, the roster template has three columns. “Entity type” is optional and takes the Chinese values for organization or individual; if the column is missing, the type is inferred from the ID and name. “Contact person” is required for organization rows and optional for individuals. “Contact details” is optional. The import dialog in “Case handling” shows the field requirements and offers “Download roster template.”",
          zh: "「唯一识别码」就是债权人之后从专属链接核验身份时，与名册「名称」一起填写的识别码，请填写债权人本人知道的同一个值。模板示例行中，企业填统一社会信用代码，个人填 18 位居民身份证号。导入时不做证件号或信用代码的校验算法：只要非空即可，最长 128 个字符。识别码必须唯一：与本文件中前面的行重复，或与名册中已有的行相同，该行都会被拒绝并提示行号。如果识别码列在表格中被存为数值或科学计数法、可能已丢失位数，该行也会被拒绝，请先把该列设为文本格式再导出。除两个必填列外，名册模板还有三列：「主体类型」选填，填「企业」或「个人」，缺少该列时按识别码和名称推断；「对接联系人」企业行必填，个人行可不填；「联系方式」选填。「案件办理」的导入界面会列出字段要求，并提供「下载名册模板」。",
        },
      },
      {
        title: { en: "Record a first paper filing", zh: "代录首次纸质申报" },
        body: {
          en: "After entering the case and importing the roster, a workspace administrator can open Case handling → Filing links and select Record paper filing next to the creditor. Check the creditor and case time zone, enter the date received, source and amounts, then save. The first save sets the case time zone and locks the entry details. Attach at least one original document and select Complete filing. To resume, use the same account and creditor. An existing draft or filing cannot be replaced. This records receipt without signing for the creditor. A date after the deadline is flagged for review. Creditors can verify the record through their filing link and contact the administrator about discrepancies.",
          zh: "登记案件并导入名册后，工作区管理员在「案件办理」→「填报链接」找到债权人，点「代录纸质申报」。核对债权人和案件所在地时区，填写收到日期、来源和分笔金额后保存。首次保存会固定案件时区，已保存的代录信息不能修改。上传至少一份原件后点「完成代录」。中途离开可用原账号从同一入口继续。已有草稿或申报不能覆盖。代录不替债权人签名，收到日期晚于截止日仅标记「需复核」。债权人可通过填报链接核对记录，如有出入请联系管理人。",
        },
      },
      {
        title: { en: "Manage access and follow up", zh: "管理链接和跟进申报" },
        body: {
          en: "Creditors verify their roster details from their link and can submit claims and attachments without a workspace account. Revoke or reissue a link if needed. The old link and its session lose access. Use the “Creditor follow-up” view to find outstanding submissions, request additional material, and review replies.",
          zh: "债权人从专属链接核验名册信息后，可提交申报和附件，无需工作区账号。需要时可作废或换发，旧链接及其会话将失效。在「门户催办」筛查待提交或待补正的申报，发出补正要求并查看回复。",
        },
      },
      {
        title: { en: "Publish a decision and download correspondence", zh: "发布审查结论并导出往来" },
        body: {
          en: "Review the submission and supporting material, then publish the reviewed decision from the case review page. Creditors see published versions. Internal notes stay in the case workspace. Use “Export this creditor’s correspondence” or “Export all case correspondence” for CSV copies.",
          zh: "审核申报和材料后，在审查对账页面发布审查结论。债权人可查看已发布版本，内部笔记保留在案件工作区。需要留档时，可用「导出此人往来」或「导出全案往来」下载 CSV。",
        },
      },
    ],
  },
  {
    // docs/pilot/meeting-host-guide.md、docs/runbooks/meeting-pilot-web-verification.md、web/src/lib/i18n/meeting.zh.ts 与 meeting.en.ts。
    id: "meetings",
    title: { en: "Meetings and roster verification", zh: "会议与名册核验" },
    articles: [
      {
        title: { en: "Start a team or guest meeting", zh: "发起团队或访客会议" },
        body: {
          en: "Open “Meetings” in the web app and choose “Start team meeting” to meet with workspace members. For outside guests, choose “Create a meeting with guest access.” Enable guest access in the meeting, send the guest link, and admit guests from the waiting room. Cloud audio and video recording is off by default for routine meetings.",
          zh: "在网页版打开「会议」，点「发起团队会议」与工作区成员开会。如需邀请外部访客，选择「创建可邀请访客的会议」，在会中开启访客入口，发送访客链接，再从等候室放行。日常会议默认关闭云端音视频录制。",
        },
      },
      {
        title: { en: "Set up a roster-verified meeting", zh: "设置名册核验会议" },
        body: {
          en: "Roster meetings are an add-on service. If the feature is not enabled, an administrator cannot turn it on from the page and must ask Jiji Support to enable the meeting service. Once enabled, open “Meetings” → “Manage creditors’ meetings,” select the case roster, choose the admission method, create the meeting and issue individual passes. Send each attendee their link and access code privately.",
          zh: "名册会议属于需单独开通的能力。未启用时，管理员不能在页面自行打开，需联系吉吉客服申请开通。启用后，进入「会议」→「管理债权人会议」，选择本案名册和准入方式，创建会议并签发个人参会凭证，再把每人的链接和访问码私下发送。",
        },
      },
      {
        title: { en: "Verify attendees and manage the floor", zh: "核验参会人并管理发言" },
        body: {
          en: "Attendees open their links in a browser, enter the access code and requested roster details, and acknowledge the recording notice before entry. In the host console, create a poll, choose the applicable groups and start voting. The console shows group totals and individual ballots. If you use a waiting room, admit attendees individually. After the meeting ends, open the evidence section and download the meeting evidence package once it is sealed.",
          zh: "参会人用浏览器打开自己的链接，输入访问码和要求校对的名册信息，入场前确认录制告知。主持人在控制台创建表决，选择适用的分组并点击「发起表决」；控制台显示分组统计和逐票明细。若设有等候室，请逐位准入。会议结束后进入存证区域，待存证封存后下载会议存证包。",
        },
      },
    ],
  },
  {
    // .scratch/operating-iteration-plan/issues/17-claims-ai-review-tasks.md、server/ai/mastra/workflows/router-workflow-suspend.test.ts、legal 服务条款第 9 节。
    id: "ai-assistant",
    title: { en: "AI assistant and proposals", zh: "AI 助手与提案" },
    articles: [
      {
        title: { en: "Ask about your workspace data", zh: "基于工作区资料提问" },
        body: {
          en: "Open Jiji from the workspace and specify the workbook, table, or record you want to review. Ask it to summarize the data you can access or draft a suggested change. Review the sources and check the answer before relying on it.",
          zh: "从工作区打开吉吉，明确要核对的工作簿、数据表或记录。可请它汇总你有权访问的数据，或起草修改建议。使用回答前，请核对依据和内容。",
        },
      },
      {
        title: { en: "Confirm a proposal before it writes data", zh: "提案经人工确认才写入" },
        body: {
          en: "When Jiji proposes a record change, check the target record, the fields, and the suggested values in the confirmation card. Confirm only the changes you intend to apply, or dismiss the proposal. Your firm remains responsible for reviewing amounts, deadlines, and legal conclusions.",
          zh: "吉吉提出记录变更时，请在确认卡核对目标记录、字段和建议值。只确认你愿意采纳的变更，也可放弃提案。金额、期限和法律结论由律所负责复核。",
        },
      },
    ],
  },
  {
    // web/src/screens/WorkspaceBillingDetails.svelte、docs/adr/paddle-hosted-workspace-quota.md、docs/resource-quotas.md、legal 退款政策。
    id: "hosted-billing",
    title: { en: "Hosted billing and subscriptions", zh: "托管版账单与订阅" },
    articles: [
      {
        title: { en: "Review your subscription", zh: "查看订阅" },
        body: {
          en: "A workspace administrator can use “Subscription & billing” to review a linked subscription’s plan, seats, current billing period, scheduled cancellation, and recent transactions. If a plan or seat change is available, check the effective date on the confirmation screen. If the option you need is unavailable, contact your billing contact.",
          zh: "工作区管理员可在「订阅与账单」查看已绑定订阅的套餐、席位、当前账期、计划取消状态与最近交易。如页面提供套餐或席位变更，请在确认前核对生效时间。找不到所需的变更或取消入口时，请联系付款方。",
        },
      },
      {
        title: { en: "Open the Paddle customer portal", zh: "打开 Paddle 客户门户" },
        body: {
          en: "In “Subscription & billing,” select “Manage subscription” or “View receipts in customer portal” to open Paddle in a new window. Use it to manage payment methods and view invoices. If neither option is available, ask your billing contact.",
          zh: "在「订阅与账单」中点击「管理订阅」或「在客户门户查看收据」，在新窗口打开 Paddle 客户门户，管理付款方式和查看发票。如果两个入口都不可用，请联系付款方。",
        },
      },
      {
        title: { en: "Check seats and quotas", zh: "查看席位与配额" },
        body: {
          en: "Where paid seats apply, active human members and pending members count toward the seat limit. Open “Workspace settings” to check resource limits and usage for tables, fields, and records. When a resource reaches its applicable limit, further net growth in that resource is blocked.",
          zh: "适用付费席位的工作区中，未停用的真人成员计入席位，包含待加入成员。打开「工作区设置」，可核对表、字段和记录的资源上限与用量。达到某项资源上限后，该项资源的进一步增长会受到限制。",
        },
      },
      {
        title: { en: "What happens when access ends?", zh: "试用或订阅结束后怎么办？" },
        body: {
          en: "When your trial or hosted subscription ends, the workspace becomes read-only. You can still view data you have access to. A workspace administrator can select “Export business data” in “Workspace settings.” Existing creditor filing links pause. When a paid plan becomes active or a renewal takes effect, editing and any still-valid filing links resume automatically.",
          zh: "试用或托管订阅结束后，工作区只读，仍可查看你有权限访问的数据。工作区管理员可在「工作区设置」中选择「导出业务数据」。已发出的债权人申报链接会暂停。购买的套餐或续费生效后，工作区自动恢复编辑，仍有效的申报链接也会自动恢复。",
        },
      },
    ],
    links: [{ label: { en: "Refund policy and how to request a refund", zh: "退款政策及申请方式（英文）" }, href: "/legal/refunds/" }],
  },
  {
    // legal 服务条款第 6–7 节、docs/adr/self-host-bundle.md、deployer/README.md、docs/runbooks/self-host-idp-provisioning.md。
    id: "private-cloud",
    title: { en: "Private Cloud", zh: "私有云版" },
    articles: [
      {
        title: { en: "One-time license and first-year support", zh: "一次性许可与首年升级" },
        body: {
          en: "The one-time license covers one production deployment for your organization, with no per-seat license fee. The first 12 months of updates and support are included. Renew support for newer releases after that period. Your installed version can continue to be used under the license terms.",
          zh: "一次性许可适用于机构内部的一套生产部署，许可不按席位收费，包含首 12 个月升级与支持。此后可续订支持以获得新版，已安装的版本可按许可条款继续使用。",
        },
      },
      {
        title: { en: "Prepare your own server", zh: "自带服务器的准备事项" },
        body: {
          en: "For an assisted installation, prepare a server you control, a DNS domain, and the first administrator’s email. On x86_64 and aarch64, supported systems are Ubuntu 22.04/24.04, Debian 12, RHEL 9, Rocky Linux 9, and AlmaLinux 9. EL9 has been validated in containers. Agree with the delivery team on host acceptance criteria, temporary SSH access, backup responsibilities, and any model-service configuration.",
          zh: "采用协助安装时，请准备由你方控制的服务器、可管理 DNS 的域名和首位管理员邮箱。x86_64 和 aarch64 均支持 Ubuntu 22.04 / 24.04、Debian 12、RHEL 9、Rocky Linux 9 和 AlmaLinux 9。EL9 已完成容器验证。请与交付团队约定真实主机验收、临时 SSH 访问、备份分工及按需使用的模型服务配置。",
        },
      },
      {
        title: { en: "Prepare for a one-click deployment review", zh: "一键交付评估的准备事项" },
        body: {
          en: "Ask the delivery team to confirm the deployment option and region for your organization. Have your own cloud account, intended region, domain, and administrator email ready. Review the proposed resources and provider charges before approving a plan. For an agreed deployment, grant only the minimum temporary access specified in the plan and revoke it after handoff.",
          zh: "先请交付团队确认机构适用的交付方案和地区。准备自有云账号、拟部署地域、域名及管理员邮箱，核对计划中的资源和云厂商费用后再批准方案。已约定交付且确需授权时，按方案授予最小范围的临时权限，并在交接后撤销。",
        },
      },
    ],
    links: [{ label: { en: "License and deployment terms", zh: "许可与部署条款" }, href: { en: "/legal/terms/", zh: "/zh/terms/" } }],
  },
  {
    // web/src/features/editor/registries/menu.ts、docs/runbooks/legal-data-retention.md、legal 服务条款第 15 节与隐私政策第 7 节。
    id: "export-and-leave",
    title: { en: "Exporting your data and leaving", zh: "数据导出与离开" },
    articles: [
      {
        title: { en: "Save the data your firm needs", zh: "保存律所需要的数据" },
        body: {
          en: "For individual workbooks, use “Export CSV” in the editor. For a business archive, ask a workspace administrator to select “Export business data” in “Workspace settings.” The TAR includes shared records, worksheets, registered claim files and a SHA-256 manifest, not private chats, sealed meeting evidence or files behind external links. Stay on the page until export finishes and check the download.",
          zh: "导出单个工作簿时，在编辑器点「导出为 CSV」。如需业务数据包，请工作区管理员在「工作区设置」点「导出业务数据」。TAR 包含共享业务记录、工作表、已登记的申报附件和 SHA-256 清单，不含私人对话、封存的会议存证及外链文件。请等导出完成再离开页面，并核对下载文件。",
        },
      },
      {
        // server/src/workspaces/business-export.ts（BUSINESS_TABLES 与 manifest excluded）、server/src/routes/claims-portal.ts（business-export 管理员校验）、server/src/routes/meeting-roster.ts（evidence 下载与管理员校验）、server/src/meeting/evidence-archive.ts。
        title: { en: "Checklist before you leave", zh: "离开前的归档清单" },
        body: {
          en: "Before you leave, download two kinds of files separately. (1) Business data package: a workspace administrator opens “Workspace settings” and selects “Export business data” to download one workspace.tar. It contains the shared business records, registered worksheets (including meeting archive worksheets), registered claim attachments and a SHA-256 manifest. It does not contain sealed meeting evidence packages. (2) Meeting evidence packages, one per meeting: for each roster meeting, a workspace administrator opens the meeting in “Meetings” → “Manage creditors’ meetings” and selects “Download evidence package” in the evidence section after the evidence is sealed, which downloads that meeting’s meeting-evidence.tar. Repeat this for every meeting you need to keep. Then open each downloaded file and check it against the manifest.",
          zh: "离开前请分别下载两类文件。（1）业务数据包：由工作区管理员在「工作区设置」点「导出业务数据」，下载一个 workspace.tar，内含共享业务记录、已登记的工作表（包括会议归档工作表）、已登记的申报附件和 SHA-256 清单；其中不包含封存的会议存证包。（2）会议存证包（逐场下载）：每场名册会议由工作区管理员进入「会议」→「管理债权人会议」，打开该场会议，待存证封存后在存证区域点「下载存证包」，下载该场会议的 meeting-evidence.tar；需要留存的每场会议都要分别下载。下载后请逐个打开文件，并对照清单核对。",
        },
      },
      {
        title: { en: "Check when the export window ends", zh: "核对导出窗口与保留期限" },
        body: {
          en: "The Terms of Service provide a 30-day export window after a Hosted Service subscription ends. The end date determines the window. After the window, active copies are handled under the Terms, and backups follow their normal rotation. The Privacy Policy explains retention required by law.",
          zh: "根据服务条款，托管版订阅实际结束后有 30 天导出窗口，按服务结束日期起算。窗口结束后按条款处理在线副本，备份按正常轮转周期清理。依法需保留的情形见隐私政策。",
        },
      },
    ],
    links: [
      { label: { en: "Workbook export instructions", zh: "工作簿导出步骤" }, href: "#workbooks" },
      { label: { en: "Terms of Service", zh: "服务条款" }, href: { en: "/legal/terms/", zh: "/zh/terms/" } },
      { label: { en: "Privacy Policy", zh: "隐私政策" }, href: { en: "/legal/privacy/", zh: "/zh/privacy/" } },
    ],
  },
];

export const helpFaq: readonly HelpArticle[] = [
  {
    // web/src/lib/i18n/workspace.zh.ts 与 server/src/workspaces/workspace-scope.test.ts。
    title: { en: "Why is my workspace missing after I sign in?", zh: "登录后找不到工作区怎么办？" },
    body: {
      en: "Check the email address you used to sign in. Ask the workspace administrator to verify that this address was added to the correct workspace.",
      zh: "先检查登录邮箱，再请工作区管理员核对该邮箱是否已添加至正确的工作区。",
    },
  },
  {
    // docs/adr/workspace-as-database.md、server/src/db/entity-member-permissions.integration.test.ts。
    title: { en: "How do I keep different matters visible to different teams?", zh: "如何让不同团队只看到各自案件？" },
    body: {
      en: "Use separate workspaces and invite only the members who need each matter. Members can see all rows in their workspace’s default shared business tables. Changing a table view’s filter does not change access.",
      zh: "按案件拆分工作区，并只邀请需要接触该案件的成员。同一工作区中，成员可查看默认共享业务表的全部行，筛选视图不会改变访问权限。",
    },
  },
  {
    // docs/adr/creditor-token-submit.md、docs/pilot/external-participant-guide.md。
    title: { en: "Does a creditor need a workspace account?", zh: "债权人需要工作区账号吗？" },
    body: {
      en: "A creditor can submit a claim or attend a roster-verified meeting in a browser using the active personal link for that action, without a workspace account. If the workspace becomes read-only, filing links pause. Still-valid filing links resume automatically when paid access is restored.",
      zh: "债权人可在浏览器打开对应且有效的专属链接申报或参加名册核验会议，无需工作区账号。工作区进入只读后，申报链接会暂停；付费服务恢复后，仍有效的申报链接自动恢复。",
    },
  },
  {
    // web/src/screens/WorkspaceBillingDetails.svelte、web/src/lib/i18n/billing.zh.ts。
    title: { en: "What if the Paddle portal doesn’t open?", zh: "Paddle 客户门户打不开怎么办？" },
    body: {
      en: "If your browser blocked the new window, allow pop-ups for the workspace and try again. If the billing page says the portal is unavailable, contact your organization's billing contact.",
      zh: "如果浏览器拦截了新窗口，请允许该工作区打开弹窗后重试。如果账单页提示门户不可用，请联系机构付款负责人。",
    },
  },
];
