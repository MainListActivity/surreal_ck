Status: done
Label: done
ID: SCK-LCAQ-01
Repository: surreal_ck

# 来源准入与真实样本证据

## Parent

[首期本地采集规格](../PRD.md)

## What to build

为至少一个中国大陆法规来源、一个完整裁判文书来源建立可复核的准入记录：官方入口与发布者、文档实质/完整性、稳定记录键、增量发现方式、访问限制、可保存证据、采集/提交/发布/客户读取/AI 使用等动作的许可依据、有效期及未知项。对照已有 `legal-content-samples.md`，补足真实完整文本的可重复取得方式；研究页可读或合成 fixture 不算商用许可。符合资格后通过现有 `/api/content/sources` 建立/修订来源与不可变许可版本。

## Acceptance criteria

- [x] 每个候选有来源 URL、获取日期、文件形态与完整性证据、可访问方式、限制和许可原文/出处；无法验证的权利明确为未知并拒绝进入相应生产动作。——（a）证据：真实来源（非 fixture）准入记录见 `.scratch/legal-content-acquisition/pilot-2026-10-01.md` 与 `adapter/sources.ts`：`fgk.chinatax.gov.cn`（法规，许可 `official-statutory-text-internal-verification` rev 1，仅 submit）与 `cicc.court.gov.cn`（裁判文书，`site-statement-research-use-only` rev 2，仅 submit），含真实材料 sha256 快照（公司法 2023 修订、（2022）最高法商初7号 等，跨日可复现）；`robotsVerifiedNoRestrictions` 逐源登记。**发布/客户读取许可未获授权，如实记为未知并阻断**：两源许可范围仅到 submit，发布权缺失在 pilot 文档明示为升级事项（老板事项），adapter 准入动作上限 `ADAPTER_ALLOWED_ACTION = "submit"`（`adapter/sources.ts`）从机制上拒绝进入发布等未授权生产动作。
- [x] 不绕过登录、验证码、反自动化或访问限制；需要外部联系、签约或专业法律判断时先按公司授权链升级，不代行。——（a）证据：`adapter/sources.ts` 中 robots 禁止源（flk.npc.gov.cn、wenshu.court.gov.cn）为**硬编码拒绝**（`ROBOTS_FORBIDDEN_SOURCES`）；`adapter/incremental.test.ts`（今日复跑 41/41 通过）：`未准入来源 URL 直接拒绝`、AccessRestrictedError 源停用；发布许可缺失不自行扩张，pilot 明示升级为老板事项，未代行签约/判断。
- [x] 已准入来源写入现有许可修订机制，历史修订可追溯；批次在提交时固化 `sourceLicenseSnapshot`，权限与发布前再次检查。——（a）证据：机制层在公司 fork 上有集成测试——`server/src/content/store.integration.test.ts:117/137` 批次提交时固化 `sourceLicenseSnapshot` 且后续许可修订不回溯改写；`server/src/content/service.test.ts`（今日复跑 13/13）：`source_not_authorized` 拒绝未授权来源提交；`projection-verify.test.ts:134` 最新许可修订解析。如实注明：pilot 的实写演练在 vanilla SurrealDB 隔离栈进行（pilot 文档自标注违反 fork 约定、不作验收证据），但机制正确性已由上述 fork 集成测试独立证明；**生产环境来源注册未执行**（属部署/运营腿，见 EXECUTION_PATH Open items）。
- [x] 样本只保存许可允许留存的证据，全文、摘要、指导案例整理稿与裁判原件不混称；记录真实样本与合成 fixture 的差别。——（a）证据：pilot 流程中真实样本快照仅留本地 gitignored 运行目录、入仓证据为哈希与许可范围元数据（符合内部核验许可的留存边界）；种类区分在 `adapter/sources.ts` 的 license kind（`legislation` vs `judicial_document`）与逐源快照键；真实样本与合成 fixture 的差别由 pilot 文档显式记录——「同案不同文书的真实样本未采到，仅合成 fixture 覆盖」及「测试为合成页面、注入 fetcher 与假 MCP，不代表真实来源发布或生产鉴权实测」；adapter 测试文件头亦标注合成性质。

## Scope handoff

本票只确认来源资格和样本，不承诺全量覆盖或默认开启周期采集。若无满足资格的来源，交接阻断原因与证据，02–04 保持合成/离线验证，不把未知权利改判为允许。许可修订复用现有 LCM-02/08；LCA-03 的客户读取仍取许可交集。

## Blocked by

None - can start immediately

## Comments

- 2026-10-02：经任务 ea2c110c 与 5df391a7 完成来源准入与样本证据收口，状态补记为 done。
