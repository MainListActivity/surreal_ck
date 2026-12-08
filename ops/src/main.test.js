import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { entitlementCopy } from "./entitlement-copy.js";

const source = readFileSync(new URL("./main.js", import.meta.url), "utf8");
const authSource = readFileSync(new URL("./auth.js", import.meta.url), "utf8");
const callbackSource = readFileSync(new URL("./callback.js", import.meta.url), "utf8");
const zhEntitlement = entitlementCopy("mp_lang=zh");

describe("运营启用摘要页面", () => {
  test("复用授权摘要 API，支持详情、分页与明确数据来源", () => {
    expect(source).toContain('data-view="activation"');
    expect(source).toContain("/ops/activation-summaries?limit=25");
    expect(source).toContain("/ops/activation-summaries/${encodeURIComponent(summaryId)}");
    expect(source).toContain('data-view="followup"');
    expect(source).toContain("/ops/activation-opportunities?limit=25");
    expect(source).toContain("/ops/follow-ups?limit=25");
    expect(source).toContain("/claim");
    expect(source).toContain("团队提供");
    expect(source).toContain('summary.contractVersion === "2"');
    expect(source).toContain("固定运行问题解决率");
    expect(source).toContain("不适用和结果待核实保持独立显示");
    expect(source).toContain("新鲜度以摘要更新时间");
    expect(source).toContain("逐指标口径与来源");
    expect(source).toContain("metric.definition");
    expect(source).toContain("各指标窗口见口径说明");
    expect(source).toContain("/ops/product-entitlements/workspaces/");
    expect(source).toContain("/ops/product-entitlements/assignments");
    expect(source).toContain("productAssignAttempt");
    expect(source).toContain("${copy.noAiLedger}");
    expect(zhEntitlement.noAiLedger).toBe("尚无可用 AI 额度账本");
    expect(source).toContain("${copy.capacity}");
    expect(source).not.toContain("资源 applied");
    expect(zhEntitlement.capacity).toBe("资源容量");
  });

  test("工作区目录支持归档筛选与工作区 keyset 翻页", () => {
    expect(source).toContain('id="workspace-status-filter"');
    expect(source).toContain('option value="archived"');
    expect(source).toContain('workspaceStatus: statusFilter');
    expect(source).toContain('params.set("workspaceCursor", workspaceSearchState.nextCursor)');
    expect(source).toContain('result.workspace_next_cursor');
    expect(source).toContain('id="workspace-search-more"');
    expect(source).toContain('void search(workspaceSearchState.query, { append: true })');
  });

  test("配额运营动作保留 preflight、确认提交、状态轮询与 capability 过滤", () => {
    expect(source).toContain('availableQuotaOpsActions(view.operator?.capabilities || [])');
    expect(source).toContain('api("/ops/quota/context")');
    expect(source).toContain('api("/ops/quota/preflight"');
    expect(source).toContain('api("/ops/quota/intents"');
    expect(source).toContain('api(`/ops/quota/intents/${encodeURIComponent(id)}`)');
    expect(source).toContain('Fresh preflight 与影响预览');
    expect(source).toContain('我确认已核对 current/target、fresh usage、预计 overage 和 effective_at');
    expect(source).toContain('HTTP 202 只表示 intent 已持久化');
    expect(source).toContain('quotaActionRequiresPlan(kind)');
    expect(source).toContain('quotaActionRequiresOverride(kind)');
    expect(source).toContain('newQuotaRequestId()');
  });
});

describe("LCA13 运营解释与交付修复界面", () => {
  test("权益来源展示理由/操作者/撤销状态，赠送与撤销走独立能力端点", () => {
    expect(source).toContain("/ops/product-entitlements/grants");
    expect(source).toContain("/ops/product-entitlements/grants/revoke");
    expect(source).toContain("giftGrantAttempt");
    expect(source).toContain("window.prompt(copy.revokeReason)");
    expect(zhEntitlement.revokeReason).toBe("撤销理由（写入审计）");
    expect(source).toContain("${copy.reason}");
    expect(zhEntitlement.reason).toBe("理由：");
    expect(source).toContain("${copy.operator}");
    expect(zhEntitlement.operator).toBe("操作者：");
    expect(source).toContain("${copy.revoked}");
    expect(zhEntitlement.revoked).toBe("已撤销");
  });

  test("交付修复先展示当前与目标影响，限定修订重试且幂等", () => {
    expect(source).toContain("/delivery-preview");
    expect(source).toContain("/delivery-repair");
    expect(source).toContain("expectedCurrentRevision");
    expect(source).toContain("${copy.currentSnapshot}");
    expect(zhEntitlement.currentSnapshot).toBe("当前快照修订");
    expect(source).toContain("${copy.targetRevision}");
    expect(zhEntitlement.targetRevision).toBe("目标绑定修订");
    expect(source).toContain("${copy.retry}");
    expect(zhEntitlement.retry).toBe("重试交付（限定修订）");
  });

  test("异常队列区分三类系统失败并排除正常到期", () => {
    expect(source).toContain("/ops/product-entitlements/exceptions");
    expect(source).toContain("已确认商业来源未交付");
    expect(source).toContain("内容投影故障");
    expect(source).toContain("AI 结算异常");
    expect(source).toContain("正常到期与合法 over_limit 不算系统失败");
  });

  test("AI 预留/结算状态展示卡死预留异常", () => {
    expect(source).toContain("${copy.aiBalances}");
    expect(zhEntitlement.aiBalances).toBe("可用 / 已预留 / 已结算");
    expect(source).toContain("${copy.aiOtherBalances}");
    expect(zhEntitlement.aiOtherBalances).toBe("暂停 / 已终止 / 已过期");
    expect(source).toContain("copy.stuck(ai.stuckReservations)");
    expect(zhEntitlement.stuck(3)).toBe("结算异常：3 条预留未收敛");
    expect(source).toContain("${copy.verification}");
    expect(zhEntitlement.verification).toBe("内容投影核验");
  });

  test("可读只由 read 成立：metadata 交集展示为仅目录可见而非可读", () => {
    // 口径与 fn::content_reader_action 一致：read 双侧才计"可读"；
    // browse/search 交集单独计数并如实标注"仅目录可见"，不冒充可读。
    expect(source).toContain("`${copy.readable} ${valueOrDash(item.readableItems)}`");
    expect(zhEntitlement.readable).toBe("可读");
    expect(source).toContain("${copy.metadataOnly}");
    expect(zhEntitlement.metadataOnly).toBe("仅目录可见");
    expect(source).toContain("item.metadataItems");
    expect(zhEntitlement.blockedReason.read_denied).toBe("许可未含 read（仅目录可见）");
    // read_denied 是许可事实（⚠ 中性标注），不得渲染成系统故障（✗）。
    expect(source).toContain('s.reason === "read_denied"');
  });
});

describe("同域子路径生产发布", () => {
  // 生产挂在 https://l.maplayer.top/ops/（VITE_OPS_BASE=/ops/），
  // 所有回跳/登出/重定向必须跟随 BASE_URL，不能写死根路径。
  test("OIDC redirect 与登出回跳跟随 BASE_URL", () => {
    expect(authSource).toContain('new URL("auth/callback.html", window.location.origin + import.meta.env.BASE_URL)');
    expect(authSource).toContain("post_logout_redirect_uri: window.location.origin + import.meta.env.BASE_URL");
    expect(authSource).not.toContain('`${window.location.origin}/auth/callback.html`');
    expect(callbackSource).toContain("window.location.replace(import.meta.env.BASE_URL)");
    expect(source).toContain("window.location.replace(import.meta.env.BASE_URL)");
    expect(source).not.toContain('window.location.replace("/")');
  });

  // IdP 无 end_session 端点：登出 = 本地 removeUser + 同源窄代理
  // RFC 7009 撤销 access/refresh token + /ops/ 回跳，三者缺一不可。
  test("登出经窄代理撤销 token 而不只是本地清理", () => {
    expect(source).toContain("signOutOps(userManager, user)");
    expect(authSource).toContain("/auth/ops/revoke");
    expect(authSource).toContain("removeUser");
    expect(authSource).toContain('token_type_hint');
    expect(authSource).not.toContain("end_session_endpoint");
  });
});

describe("邀请开通页挂载", () => {
  test("main.js 挂载邀请开通页、切页加载 token 状态、复用 apiRaw，并可把 subject 交给测试账号页", () => {
    expect(source).toContain('import { invitationsMarkup, setupInvitations } from "./invitations.js";');
    expect(source).toContain('data-view="invitations">邀请开通</button>');
    expect(source).toContain("${invitationsMarkup()}");
    expect(source).toContain('"testaccounts", "invitations"].includes');
    expect(source).toContain('document.querySelector("#invitations-view").hidden = activeView !== "invitations";');
    expect(source).toContain('if (activeView === "invitations" && user) void invitations.loadTokenStatus();');
    expect(source).toMatch(/setupInvitations\(\{\s*fetchRaw: apiRaw,/u);
    expect(source).toContain("testAccounts.useSubject(subject)");
  });
});

describe("hidden 属性生效", () => {
  test("作者样式的 display 不得盖过 [hidden]（否则未选中的页签全部同时显示）", () => {
    const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");
    expect(css).toContain("[hidden] { display: none !important; }");
  });
});
