# 营销站全球品牌、多语言与区域化方案（PRD）

Status: ready-for-agent（法律文本定稿前需老板确认 §6 的待定项）
更新时间：2026-12-03
核对基线：`main` 693ac788；`marketing/` 为 Astro 7.1.6 静态站，部署到 Cloudflare Pages（`www.maplayer.top`）
关联：[一键交付 PRD](../one-click-delivery/PRD.md)（定价、结账、交付协议与本 PRD 共用区域配置）

> 合规文本由 Claude 起草，并以 CI 门禁执行。经营者为美国个人独资（sole proprietor），对合同承担无限个人责任，因此**服务条款中的责任限制、免责与赔偿条款，建议在对外签约前由美国执业律师做一次性审阅**。本文不构成法律意见。

## 1. 已确定的经营决策（2026-12-03 老板）

| 决策 | 内容 | 对方案的影响 |
| --- | --- | --- |
| 美国经营主体 | 老板以个人身份经营（sole proprietorship），不设新主体；经营地 Portland, Oregon | 条款中的服务提供方为老板个人（可加注册商号）；适用俄勒冈州法律，诉讼地 Multnomah County |
| 中国 | 备案与境内实际运营**暂缓**；主体待定；云服务商暂定阿里云 | 不做境内托管、不挂备案号；保留 `cn` 区域配置和中文法律文本，但只描述现阶段的跨境服务关系 |
| 域名 | **单一域名 `www.maplayer.top`**，强化全球品牌 | 语言走 URL 路径，区域（法域）在边缘按访客判定；不同区域共享同一套页面，差异体现在法律文本、价格、模块和页脚 |
| 欧盟 | 一并处理 | `eu` 区域配置 + GDPR 文本；不设单独站点 |

## 2. 两个维度：语言在 URL，区域在边缘

### 2.1 语言（locale）

| 路径 | 语言 | 说明 |
| --- | --- | --- |
| `/` | en | 全球品牌默认语言，`hreflang="x-default"` |
| `/zh/` | zh-Hans | 现有中文内容迁移到此；中国客户的书签和外链用 301 从旧路径跳到 `/zh/...` |

- 不按语言强制跳转。根据 `Accept-Language` 在页面顶部提示“切换到中文”，选择记在 `localStorage`。
- 每页输出 `hreflang`（en、zh-Hans、x-default）和 `canonical`，`<html lang>` 与路径一致。
- 后续加语言只需新增字典与路径（如 `/de/`），不改页面。

### 2.2 区域（region）——决定适用哪套法律文本和商业配置

| 区域 | 判定（Cloudflare `request.cf.country`） | 适用法律文本 | 币种 |
| --- | --- | --- | --- |
| `us` | US | 美国版（俄勒冈法） | USD |
| `eu` | EU/EEA 成员国，以及 GB、CH（规则近似，统一按 GDPR 级别处理） | 欧盟版 | EUR |
| `cn` | CN | 中国版（跨境服务） | CNY |
| `intl` | 其他国家/地区 | 美国版 + 国际条款（与 `us` 共用文本） | USD |

- **判定优先级**：用户在页脚“区域”选择器的显式选择 > 边缘地理判定 > 默认 `intl`。
- **合同以结账为准**：浏览时的区域只决定默认展示；真正约束双方的条款版本，由**结账时客户填写的账单国家**决定，并把条款版本号与哈希写入订单（见一键交付 PRD）。
- **实现方式**：Cloudflare Pages Functions 的 `functions/_middleware.ts` 用 `HTMLRewriter` 给 `<html>` 写入 `data-region` 属性，并改写页脚法律链接、价格块。静态 HTML 中同时包含各区域的价格与模块片段，用 `[data-region]` 选择器控制显示，避免客户端闪烁，也不影响缓存（中间件按区域设置 `Vary` 等价的缓存键）。
- **SEO**：同一 URL 对爬虫按默认区域（`intl`）渲染；区域差异只出现在价格、页脚、法律链接等非索引关键区块，不做区域化 URL，避免重复内容。

### 2.3 区域特征配置

```ts
// marketing/src/regions/types.ts（共享给 web 的部分放到 shared/）
interface RegionProfile {
  id: "us" | "eu" | "cn" | "intl";
  legalSet: "us" | "eu" | "cn";               // 适用的法律文本集合
  currency: "USD" | "EUR" | "CNY";
  priceDisplay: { taxNote: string };          // 如 “Prices exclude sales tax” / “含增值税”
  modules: {
    bankruptcyCn: boolean;                    // 中国破产专题：仅 cn 默认展示；其他区域在 /zh/ 仍可访问
    meeting: boolean;
    byocDelivery: boolean;                    // 一键交付到客户自有云
  };
  deliveryClouds: readonly CloudProviderId[]; // 一键交付里默认排序的云厂商（如 cn → aliyun 优先）
  supportHours: { timezone: string; label: string };  // us/intl：America/Los_Angeles；cn：Asia/Shanghai
  disclosures: {
    aiAssistant: true;                        // 吉吉客服的 AI 告知，所有区域都开
    dataLocation: string;                     // 托管版数据存放地的如实描述
    crossBorder?: string;                     // cn / eu：跨境传输说明
  };
}
```

页面只读 `RegionProfile`，不写 `if (region === "cn")`。

## 3. 法律文本清单（由 Claude 起草，路径 `/legal/<set>/<doc>`）

所有区域统一采用“**不使用任何广告、分析或跨站追踪 cookie**”的策略：只保留严格必要项（会话、区域/语言偏好、Turnstile）。这样欧盟无需同意弹窗，美国不涉及个人数据“出售/共享”，也不需要“Your Privacy Choices”入口。日后若加分析，只用无 cookie、不跨站的方案，并先更新本节。

| 文档 | us / intl | eu | cn |
| --- | --- | --- | --- |
| 服务条款 Terms of Service | 俄勒冈法、Multnomah County 法院；服务提供方为老板个人（含商号）；B2B 为主；责任上限 = 过去 12 个月已付费用；免责声明；不提供法律意见；AI 输出需执业人员审核 | 在 us 版基础上：面向企业客户；不排除欧盟强制性消费者保护；数据处理按 DPA | 中文版；明确服务由境外个人经营者跨境提供、境内备案暂缓；争议解决条款单独设计（建议仲裁，需律师确认） |
| 隐私政策 Privacy Policy | 满足 CalOPPA 披露项（含如何响应 Do Not Track）；按 OCPA 结构写权利与请求渠道；声明不出售个人数据、不做定向广告 | GDPR 第 13 条全项；法律依据逐项；欧盟外传输与 SCC；**GDPR 第 27 条欧盟代表**（见 §6） | PIPL 告知项；跨境提供个人信息的单独告知与单独同意；**PIPL 第 53 条境内代表**（见 §6） |
| 数据处理协议 DPA | 托管版客户可签；一键交付（自有云）版本说明“业务数据不经过我方” | 托管版必签，含 SCC 与子处理者清单 | 托管版：个人信息委托处理协议 |
| 子处理者清单 | Cloudflare、IdP 托管、AI/转写提供方、支付服务商、备份存储 | 同左 | 同左 |
| 可接受使用政策 AUP | 通用 | 通用 | 通用 |
| Cookie 说明 | 并入隐私政策 | 单独页面，列出严格必要项 | 并入隐私政策 |
| 无障碍声明 | WCAG 2.1 AA 目标与反馈渠道 | 同左 | 同左 |
| 一键交付授权条款 | 见一键交付 PRD §7 | 同左 | 同左 |

版本管理：每份文本带 `version` 和生效日期，产物里计算内容哈希；结账和交付授权时把版本号与哈希写入订单。

## 4. 代码结构与门禁

```text
marketing/
  functions/_middleware.ts      # 边缘：区域判定、data-region、页脚与法律链接改写
  src/regions/                  # RegionProfile（us/eu/cn/intl）
  src/i18n/en.ts zh-Hans.ts     # `satisfies Messages`，缺键编译失败
  src/legal/<set>/<doc>.<locale>.md
  src/pages/[...locale]/...     # Astro 内置 i18n 路由，prefixDefaultLocale: false
  src/components/SiteFooter.astro RegionSwitcher.astro LanguageNotice.astro
```

部署注意：`prepare-sites.mjs` 目前生成的 `dist/server` Worker 从未被 Pages 加载（仓库注释已承认）。改为标准 Pages Functions 目录 `functions/`，由 `wrangler pages deploy` 一并上传。

`scripts/check-site.mjs` 门禁（CI 强制）：

- en 与 zh-Hans 字典键一致；en 页面不出现中文硬编码。
- 产物中不出现 `fonts.googleapis.com` / `fonts.gstatic.com` 或任何分析、广告脚本域名（字体改为自托管）。
- 每页页脚链接到当前区域的服务条款、隐私政策、无障碍声明；`eu` 另含 cookie 说明。
- 每页 `hreflang`、`canonical`、`<html lang>` 正确。
- 法律文本带版本号与生效日期；版本号变化但生效日期未变时失败。
- 吉吉客服挂件首屏含 AI / 处理方式告知。
- 基础无障碍检查（alt、label、对比度、键盘可达）。

`Verify production` 增加：CI 无法伪造访客国家，因此直接请求 `/legal/us/terms`、`/legal/eu/privacy`、`/zh/` 各一次并校验关键字段。

## 5. 分期

| 阶段 | 内容 | 预计 |
| --- | --- | --- |
| 1 框架 | 文案抽取到 `zh-Hans.ts`（中文外观零变化，迁到 `/zh/` 并 301）；字体自托管；Pages Functions 中间件；RegionProfile；页脚与区域选择器；门禁 | 3–4 天 |
| 2 英文全球站 | en 首页、产品、定价（区域化币种）、试用；吉吉 AI 告知 | 4–5 天 |
| 3 法律文本 | us/intl、eu、cn 三套文本起草上线；版本与哈希；律师审阅清单 | 与阶段 2 并行，3 天 |
| 4 结账与交付入口 | 定价页接入结账；“部署到你自己的云”入口（依赖一键交付 PRD） | 随一键交付 |

## 6. 合规待办（Claude 跟踪，标 ★ 的需要老板本人办理）

美国（经营地 Portland, OR）：

- ★ 若以个人姓名以外的名字（如 “Maplayer”/“吉吉”）对外经营，在 Oregon Secretary of State 登记 **Assumed Business Name**。
- ★ City of Portland / Multnomah County 的 **Business License Tax** 登记（Portland Revenue Division），以及适用时的 Metro SHS / Multnomah PFA 个人所得税。
- ★ 职业责任险（E&O）+ 网络安全险：个人独资无限责任，且一键交付会经手客户云凭证。
- 销售税：使用 Merchant of Record 结账（见一键交付 PRD），由其代收代缴各州销售税和欧盟 VAT；俄勒冈本身无销售税。
- 广告真实性（FTC Act 第 5 条、俄勒冈 UTPA）：营销页只写已上线、可演示的能力；AI 相关表述在评审清单里逐条核对。

欧盟：

- ★ 指定 **GDPR 第 27 条欧盟代表**（商业代表服务，每年数百欧元级别）。在此之前，eu 版隐私政策如实说明尚未指定，并且只做托管版欧盟客户的小范围签约。
- 欧盟 AI 法第 50 条：吉吉 AI 告知（门禁已覆盖）。

中国（跨境阶段）：

- 现有中国律所客户在使用托管版：PIPL 第 3 条使境外处理者同样受约束。★ 需要在境内**指定 PIPL 第 53 条代表**（可由境内合作方或代理机构承担），并在中文隐私政策中公示。
- 托管版调用境外 AI / 转写服务、数据存放境外，需在中文隐私政策中单独告知并取得单独同意（在应用内补同意记录，另开工单）。
- 推荐中国客户使用一键交付部署到**其自有阿里云**：业务数据留在客户账户内，我方不再是这部分数据的处理者，跨境问题大幅收敛。

## 7. 验收

- `/` 英文、`/zh/` 中文；旧中文 URL 全部 301 到 `/zh/`，无死链。
- 分别以美国、德国、中国、日本出口访问（Cloudflare 测试或代理），页脚法律链接、币种、模块显示符合 `RegionProfile`；手动切换区域后保持。
- 浏览器网络面板中，任何区域都没有广告、分析或第三方字体请求。
- 三套法律文本上线，带版本与哈希；律师审阅清单生成并归档到公司私有工作台。
