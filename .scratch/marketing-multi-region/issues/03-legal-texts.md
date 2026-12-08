Status: needs-info

# 03 · 三套法律文本与版本管理

依赖：01（可与 02 并行）

**目标**：上线 us/intl、eu、cn 三套法律文本，满足 Paddle 域名审核（服务条款、隐私政策、退款政策、价格页）和各区域披露要求。

## 范围

1. `/legal/us|eu|cn/` 下：服务条款、隐私政策、退款政策、可接受使用政策、子处理者清单、无障碍声明；eu 另加 cookie 说明；DPA（托管版、自部署版）。
2. 条款内容按 [决策记录](../../product-decisions.md) D6–D11：俄勒冈法、Multnomah County；责任上限 12 个月费用；不提供法律意见；退款规则；欧盟只售一键交付；中文版说明跨境服务关系。
3. 一键交付授权条款（一键交付 PRD §7）。
4. 每份文本带 `version`、生效日期和内容哈希，供结账与交付授权记录。
5. 律师审阅清单（责任限制、免责、赔偿、争议解决条款），归档到公司私有工作台，不进公开仓库。
6. 经营者信息使用占位配置（个人姓名 / 商号 / 联系地址），由老板在 A2 完成后填入；占位未填时 `us` 文本构建失败。

## 验收标准

- [x] 三套文本上线，页脚按区域链接正确。 _已被 D21 取代：改为一套全球英文文本（`/legal/terms|privacy|refunds/`，#409；中文 zh/terms、zh/privacy 另页）。页脚法律入口按 D21 全球方案接线，门禁校验英文页脚必须链接隐私/条款/退款/价格页。_
- [x] us 隐私政策覆盖 CalOPPA 披露项（含 Do Not Track）；eu 隐私政策覆盖 GDPR 第 13 条全部项；cn 隐私政策覆盖 PIPL 告知项及跨境单独同意。 _已被 D21 取代（区域分套 → 一套全球文本）；实质覆盖达成：实现记录确认全球英文隐私政策同时覆盖 CalOPPA（含 Do Not Track）、OCPA、GDPR 第 13 条、PIPL 权利与跨境单独同意（`marketing/src/pages/legal/privacy/`）。_
- [x] 门禁校验版本号与生效日期。 _已补（本次扫尾）：`check-site.mjs` findPolicyProblems 逐法律页面校验产物展示 `Version {version}`/`Effective {effective}` 与 `legalVersions` 登记一致；`check-site.test.ts`「法律文本版本与生效日期门禁」正反例。_

## Comments

### 2026-12-03 实现记录（Claude）

- 按 D21 改为一套全球英文文本：`/legal/terms/`、`/legal/privacy/`、`/legal/refunds/`，版本与生效日期见 `src/legal/operator.ts` 的 `legalVersions`。
- 隐私政策覆盖：CalOPPA 披露项（含 Do Not Track 说明）、OCPA 的权利与申诉流程、GDPR 第 13 条各项及法律依据、PIPL 权利与跨境单独同意、严格必要 cookie 清单。
- 新增英文价格页 `/pricing/`（定价 v2）：按 `data-site-region` 切换币种，欧盟访客只看到私有云版。
- 门禁：英文首页页脚必须链接隐私政策、服务条款、退款政策和价格页（Paddle 审核项）；`ENGLISH_HOME_READY` 为 true 时，任何页面含 `⟦TO BE FILLED⟧` 即构建失败。
- 待办：填写经营者信息（老板提供）；欧盟 / 中国专属文本（D21 之后）；子处理者清单、可接受使用政策、DPA 的独立页面；律师审阅清单。

### 主干核对

- #409 已交付全球英文条款、隐私和退款三页，`marketing/src/legal/operator.ts` 已填 D24 的经营者信息，并登记版本及生效日。#417 落地相关留存流程。D21 已批准使用一套全球英文文本，地区独立文本按该决策的后续安排处理。
- 待老板与律师确认 `marketing/src/pages/zh/{terms,privacy}.astro` 的跨境提供方、争议解决及个人信息告知定稿，以及 DPA、子处理者清单、可接受使用政策等哪些文件需要独立发布。律师确认责任限制、免责、赔偿和争议解决条款，并由负责人在公司私有工作台留存审阅结论。
- 可独立补的技术缺口在 `marketing/src/legal/operator.ts` 和 `marketing/scripts/check-site.mjs`。为现有英文法律版本记录正文哈希，并在构建时校验版本、生效日及正文摘要。交付授权已有独立的 `terms_hash`，见 `server/src/delivery/order-store.ts`。
