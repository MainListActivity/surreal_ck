import "./style.css";
import { authConfig as config, createOpsUserManager, signOutOps } from "./auth.js";
import { setupTestAccounts, testAccountsMarkup } from "./test-accounts.js";
import { invitationsMarkup, setupInvitations } from "./invitations.js";
import { entitlementCopy } from "./entitlement-copy.js";
import { capacityLabel, planLabel, productEntitlementLabels, timelineDetail, timelineTime, usageNumbers, workspaceRecordId } from "./quota-view.js";
import {
  availableQuotaOpsActions,
  buildQuotaIntentDraft,
  buildQuotaIntentInput,
  intentTerminal,
  newQuotaRequestId,
  overrideRuleOptions,
  quotaActionDefinition,
  quotaActionRequiresOverride,
  quotaActionRequiresPlan,
} from "./quota-actions.js";
import { escapeHtml } from "./html.ts";
import { legalBillingMarkup, setupLegalBilling } from "./legal-billing.ts";

const app = document.querySelector("#app");
let userManager;
let user = null;
let activeView = "quota";
const contentState = {
  sources: [],
  batches: [],
  batchesCursor: null,
  audit: [],
  auditCursor: null,
  selectedBatch: null,
};
const activationState = { items: [], cursor: null };
const followUpState = { opportunities: [], opportunityCursor: null, items: [], cursor: null };
const proposalState = { items: [], cursor: null };
const autonomyState = { policies: [], history: [] };
const agentRunState = { items: [] };
let testAccounts = { loadList: async () => undefined, useSubject: () => undefined };
let invitations = { loadTokenStatus: async () => undefined, stopPolling: () => undefined };
let legalBilling;

function setupUserManager() {
  return createOpsUserManager();
}

function renderShell() {
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div>
          <p class="eyebrow">SURREAL CK / PLATFORM OPS</p>
          <h1>运营控制台</h1>
          <p class="muted">统一查看工作区、订阅配额和平台内容维护状态。</p>
        </div>
        <div id="auth-slot"></div>
      </header>
      <nav class="section-tabs" aria-label="运营模块">
        <button class="section-tab active" data-view="quota">配额运营</button>
        <button class="section-tab" data-view="activation">团队启用摘要</button>
        <button class="section-tab" data-view="followup">机会与跟进</button>
        <button class="section-tab" data-view="proposal">建议审阅</button>
        <button class="section-tab" data-view="autonomy">Agent 授权</button>
        <button class="section-tab" data-view="content">内容维护</button>
        <button class="section-tab" data-view="testaccounts">测试账号</button>
        <button class="section-tab" data-view="invitations">邀请开通</button>
        <button class="section-tab" data-view="legalbilling">留存与计费</button>
      </nav>
      <main id="quota-view" class="layout">
        <section class="panel search-panel">
          <div class="panel-heading"><h2>工作区目录</h2><button id="refresh" class="ghost">刷新</button></div>
          <form id="search-form" class="search-form">
            <input id="search-input" type="search" placeholder="搜索工作区、账单账户或运营主体" autocomplete="off" />
            <select id="workspace-status-filter" aria-label="工作区状态">
              <option value="active">未归档</option>
              <option value="archived">已归档</option>
              <option value="all">全部状态</option>
            </select>
            <button type="submit">搜索</button>
          </form>
          <div id="search-status" class="status muted">登录后加载工作区。</div>
          <div id="results" class="results"></div>
          <button id="workspace-search-more" class="ghost more-button" hidden>加载更多工作区</button>
        </section>
        <section class="panel detail-panel">
          <div class="panel-heading"><h2>工作区详情</h2><span id="detail-badge" class="badge">未选择</span></div>
          <div id="detail" class="empty-state">从左侧选择一个工作区查看计划、资源使用和操作时间线。</div>
        </section>
        <section class="panel exception-panel">
          <div class="panel-heading"><h2>权益异常队列</h2><button id="exception-refresh" class="ghost">刷新</button></div>
          <p class="muted">区分已确认商业来源未交付、内容投影故障与 AI 结算异常；正常到期与合法 over_limit 不算系统失败。</p>
          <div id="exception-status" class="status muted">登录后加载异常队列。</div>
          <ul id="exception-list" class="audit-list"></ul>
        </section>
      </main>
      <main id="activation-view" class="activation-layout" hidden>
        <section class="panel activation-panel">
          <div class="panel-heading"><div><h2>团队启用摘要</h2><p class="muted activation-help">仅展示工作区管理员主动共享的数据；不用于收费、授权或全站可信计量。</p></div><button id="activation-refresh" class="ghost">刷新</button></div>
          <div id="activation-status" class="status muted">登录后加载授权摘要。</div>
          <div id="activation-list" class="activation-list"></div>
          <button id="activation-next" class="ghost more-button" hidden>加载更多摘要</button>
        </section>
        <section class="panel activation-panel">
          <div class="panel-heading"><h2>摘要详情</h2><span class="badge">team_supplied</span></div>
          <div id="activation-detail" class="empty-state">选择一条摘要查看口径、来源与新鲜度。</div>
        </section>
      </main>
      <main id="followup-view" class="activation-layout" hidden>
        <section class="panel activation-panel">
          <div class="panel-heading"><div><h2>运营机会</h2><p class="muted activation-help">只从新鲜、明确且仍获授权的摘要派生；未知或陈旧信号不代表流失。</p></div><button id="followup-refresh" class="ghost">刷新</button></div>
          <div id="opportunity-status" class="status muted">登录后加载机会。</div>
          <div id="opportunity-list" class="activation-list"></div>
          <button id="opportunity-next" class="ghost more-button" hidden>加载更多机会</button>
        </section>
        <section class="panel activation-panel">
          <div class="panel-heading"><div><h2>内部跟进队列</h2><p class="muted activation-help">认领使用有期限租约；这里只维护内部事项，不发送外部消息。</p></div></div>
          <div id="followup-status" class="status muted">登录后加载队列。</div>
          <div id="followup-list" class="activation-list"></div>
          <button id="followup-next" class="ghost more-button" hidden>加载更多事项</button>
        </section>
      </main>
      <main id="proposal-view" class="activation-layout" hidden>
        <section class="panel activation-panel">
          <div class="panel-heading"><div><h2>运营建议审阅</h2><p class="muted activation-help">提交建议不会执行；审批绑定动作和版本，执行时重新验证来源与能力。</p></div><button id="proposal-refresh" class="ghost">刷新</button></div>
          <div id="proposal-status" class="status muted">登录后加载建议。</div>
          <div id="proposal-list" class="activation-list"></div>
          <button id="proposal-next" class="ghost more-button" hidden>加载更多建议</button>
        </section>
      </main>
      <main id="autonomy-view" class="activation-layout" hidden>
        <section class="panel activation-panel">
          <div class="panel-heading"><div><h2>Agent 自动运营范围</h2><p class="muted activation-help">按工作区授予内部动作，实时暂停或撤权；批准不会扩大 OAuth 与运营 capability。</p></div><button id="autonomy-refresh" class="ghost">刷新</button></div>
          <form id="autonomy-form" class="source-form">
            <label>Agent 主体<input name="agentSubject" required maxlength="256" placeholder="已登记的 agent subject" /></label>
            <label>工作区 slug<input name="workspaceSlug" required maxlength="128" /></label>
            <label class="wide">允许动作<select name="actions" multiple size="9"><option value="activation.summary.read">读取授权摘要</option><option value="opportunity.read">读取机会</option><option value="follow_up.read">读取跟进</option><option value="follow_up.create">创建跟进</option><option value="follow_up.claim">认领跟进</option><option value="follow_up.update">更新跟进</option><option value="proposal.read">读取建议</option><option value="proposal.submit">提交建议</option><option value="proposal.execute">执行已批准建议</option></select></label>
            <div class="form-actions wide"><button type="submit">保存范围</button><span id="autonomy-form-status" class="status muted"></span></div>
          </form>
          <div id="autonomy-status" class="status muted">登录后加载授权。</div>
          <div id="autonomy-list" class="activation-list"></div>
        </section>
        <section class="panel activation-panel"><div class="panel-heading"><h2>授权操作历史</h2></div><div id="autonomy-history" class="activation-list"></div></section>
        <section class="panel activation-panel"><div class="panel-heading"><div><h2>Agent 运行进度</h2><p class="muted activation-help">仅显示外部运行宿主最后上报的检查点；进程退出后不会自动继续。</p></div><button id="agent-runs-refresh" class="ghost">刷新</button></div><div id="agent-runs-status" class="status muted">尚未加载。</div><div id="agent-runs-list" class="activation-list"></div></section>
      </main>
${testAccountsMarkup()}
${invitationsMarkup()}
${legalBillingMarkup()}
      <main id="content-view" class="content-layout" hidden>
        <section class="panel content-panel">
          <div class="panel-heading"><h2>来源登记与许可</h2><button id="content-refresh" class="ghost">刷新</button></div>
          <p class="muted content-help">来源的许可修订独立留痕；采集包不能自行改变许可。保存新许可会产生下一版修订。</p>
          <form id="source-form" class="source-form">
            <label>来源标识<input name="sourceKey" required maxlength="256" placeholder="官方公开库.example" /></label>
            <label>显示名称<input name="label" required maxlength="512" placeholder="官方公开资料库" /></label>
            <label>辖区<input name="jurisdiction" maxlength="128" placeholder="如：省级 / 全国" /></label>
            <label>基础 URL<input name="baseUrl" type="url" required placeholder="https://example.gov.cn" /></label>
            <label>状态<select name="status"><option value="active">active · 可采集</option><option value="inactive">inactive · 暂停</option></select></label>
            <label>来源动作<input name="allowedActions" value="submit,publish" required placeholder="submit,publish" /></label>
            <label>许可类型<input name="licenseKind" value="public" required maxlength="128" /></label>
            <label>许可生效时间<input name="effectiveFrom" type="datetime-local" required /></label>
            <label>许可动作<input name="licenseAllowedActions" value="submit,publish" required placeholder="submit,publish" /></label>
            <label>许可证据 URL<input name="evidenceUrl" type="url" placeholder="https://example.gov.cn/license" /></label>
            <label class="wide">许可说明<textarea name="evidenceText" maxlength="4096" rows="2" placeholder="记录许可范围、转载条件和核验备注"></textarea></label>
            <div class="form-actions wide"><button type="submit">登记 / 修订来源</button><span id="source-status" class="status muted"></span></div>
          </form>
          <div id="source-list" class="source-list"></div>
        </section>
        <section class="panel content-panel">
          <div class="panel-heading"><h2>成品批次</h2><div class="heading-actions"><select id="batch-filter"><option value="">全部状态</option><option value="ready">ready</option><option value="partially_validated">部分通过</option><option value="rejected">rejected</option><option value="published">published</option></select><button id="batch-refresh" class="ghost">刷新</button></div></div>
          <div id="batch-status" class="status muted"></div>
          <div id="batch-list" class="batch-list"></div>
          <button id="batch-next" class="ghost more-button" hidden>加载更多批次</button>
          <div class="subpanel-heading"><h3>批次详情</h3><span id="batch-detail-status" class="muted">选择左侧批次</span></div>
          <div id="batch-detail" class="batch-detail empty-state">批次详情会显示校验结果、来源许可快照和失败原因。</div>
        </section>
        <section class="panel content-panel audit-panel">
          <div class="panel-heading"><h2>审计查询</h2><button id="audit-refresh" class="ghost">刷新</button></div>
          <form id="audit-form" class="search-form"><input id="audit-kind" placeholder="事件类型（可选）" /><input id="audit-batch" placeholder="批次 ID（可选）" /><button type="submit">查询</button></form>
          <div id="audit-status" class="status muted"></div>
          <ul id="audit-list" class="audit-list"></ul>
          <button id="audit-next" class="ghost more-button" hidden>加载更多审计</button>
        </section>
      </main>
      <footer class="footer muted">运营访问使用独立 OIDC audience；工作区成员和客户 token 不会获得此控制面。</footer>
    </div>`;
  document.querySelector("#search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void search(document.querySelector("#search-input").value);
  });
  document.querySelector("#exception-refresh")?.addEventListener("click", () => void loadExceptions());
  document.querySelector("#refresh").addEventListener("click", () => void search(document.querySelector("#search-input").value));
  document.querySelector("#workspace-status-filter")?.addEventListener("change", () => void search(document.querySelector("#search-input").value));
  document.querySelector("#workspace-search-more")?.addEventListener("click", () => void search(workspaceSearchState.query, { append: true }));
  document.querySelectorAll(".section-tab").forEach((button) => {
    button.addEventListener("click", () => {
      activeView = ["content", "activation", "followup", "proposal", "autonomy", "legalbilling", "testaccounts", "invitations"].includes(button.dataset.view) ? button.dataset.view : "quota";
      document.querySelectorAll(".section-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
      document.querySelector("#quota-view").hidden = activeView !== "quota";
      document.querySelector("#content-view").hidden = activeView !== "content";
      document.querySelector("#activation-view").hidden = activeView !== "activation";
      document.querySelector("#followup-view").hidden = activeView !== "followup";
      document.querySelector("#proposal-view").hidden = activeView !== "proposal";
      document.querySelector("#autonomy-view").hidden = activeView !== "autonomy";
      document.querySelector("#testaccounts-view").hidden = activeView !== "testaccounts";
      document.querySelector("#invitations-view").hidden = activeView !== "invitations";
      document.querySelector("#legalbilling-view").hidden = activeView !== "legalbilling";
      if (activeView === "content" && user) void loadContent();
      if (activeView === "activation" && user) void loadActivationSummaries();
      if (activeView === "followup" && user) void loadFollowUps();
      if (activeView === "proposal" && user) void loadProposals();
      if (activeView === "autonomy" && user) { void loadAutonomy(); void loadAgentRuns(); }
      if (activeView === "testaccounts" && user) void testAccounts.loadList();
      if (activeView === "invitations" && user) void invitations.loadTokenStatus();
      if (activeView === "legalbilling" && user) void legalBilling.load();
    });
  });
  testAccounts = setupTestAccounts({ fetchRaw: apiRaw, escapeHtml, isSignedIn: () => Boolean(user) });
  legalBilling = setupLegalBilling({ root: document.querySelector("#legalbilling-view"), api, isSignedIn: () => Boolean(user) });
  invitations = setupInvitations({
    fetchRaw: apiRaw,
    escapeHtml,
    isSignedIn: () => Boolean(user),
    onUseSubject: (subject) => {
      document.querySelector('[data-view="testaccounts"]').click();
      testAccounts.useSubject(subject);
    },
  });
  document.querySelector("#content-refresh").addEventListener("click", () => void loadContent());
  document.querySelector("#activation-refresh").addEventListener("click", () => void loadActivationSummaries());
  document.querySelector("#activation-next").addEventListener("click", () => void loadActivationSummaries(true));
  document.querySelector("#followup-refresh").addEventListener("click", () => void loadFollowUps());
  document.querySelector("#opportunity-next").addEventListener("click", () => void loadOpportunities(true));
  document.querySelector("#followup-next").addEventListener("click", () => void loadQueue(true));
  document.querySelector("#proposal-refresh").addEventListener("click", () => void loadProposals());
  document.querySelector("#proposal-next").addEventListener("click", () => void loadProposals(true));
  document.querySelector("#autonomy-refresh").addEventListener("click", () => void loadAutonomy());
  document.querySelector("#agent-runs-refresh").addEventListener("click", () => void loadAgentRuns());
  document.querySelector("#autonomy-form").addEventListener("submit", (event) => { event.preventDefault(); void saveAutonomy(new FormData(event.currentTarget)); });
  document.querySelector("#batch-refresh").addEventListener("click", () => void loadBatches());
  document.querySelector("#batch-filter").addEventListener("change", () => void loadBatches());
  document.querySelector("#batch-next").addEventListener("click", () => void loadBatches(true));
  document.querySelector("#audit-refresh").addEventListener("click", () => void loadAudit());
  document.querySelector("#audit-next").addEventListener("click", () => void loadAudit(true));
  document.querySelector("#audit-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void loadAudit();
  });
  document.querySelector("#source-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void registerSource(new FormData(event.currentTarget));
  });
}

function activationMetric(metric) {
  if (!metric || metric.state === "unknown") return "未知";
  if (metric.state === "not_applicable") return "不适用";
  if (metric.state === "failed") return "采集失败";
  return `${metric.count ?? 0} · ${metric.state === "completed" ? "已完成" : "未完成"}`;
}

function activationStateLabel(metric) {
  if (!metric || metric.state === "unknown") return "未知（缺少可靠证据）";
  if (metric.state === "not_applicable") return "不适用（分母为零）";
  if (metric.state === "failed") return "失败";
  return metric.state === "completed" ? "已完成" : "未完成";
}

function activationRate(value) {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function renderActivationSummaries() {
  const container = document.querySelector("#activation-list");
  if (!activationState.items.length) {
    container.innerHTML = `<div class="empty-state compact">没有团队主动共享的摘要。</div>`;
  } else {
    container.innerHTML = activationState.items.map((item) => `<button class="activation-row" data-summary-id="${escapeHtml(item.summaryId)}">
      <span><strong>${escapeHtml(item.workspaceSlug)}</strong><small>${escapeHtml(item.summary?.period?.startedAt?.slice(0, 10) || "未知周期")}</small></span>
      <span class="badge">${escapeHtml(item.summary?.stage || "unknown")}</span>
      <time>${escapeHtml(item.updatedAt)}</time>
    </button>`).join("");
    container.querySelectorAll(".activation-row").forEach((row) => row.addEventListener("click", () => void loadActivationDetail(row.dataset.summaryId)));
  }
  document.querySelector("#activation-next").hidden = !activationState.cursor;
}

function renderActivationDetail(item) {
  const summary = item?.summary;
  if (!summary) return;
  const explanations = summary.contractVersion === "2" ? [
    ["成员首次登录", summary.progress.members],
    ["工作簿", summary.progress.workbooks],
    ["导入", summary.progress.imports],
    ["体检", summary.progress.checks],
    ["复核", summary.progress.reviews],
    ["首次复核耗时", summary.outcomes.firstReview],
    ["导入质量", summary.outcomes.importQuality],
    ["问题解决率", summary.outcomes.issueResolution],
    ["多人协作", summary.outcomes.collaboration],
    ["次周更新", summary.outcomes.nextWeekUpdate],
  ].map(([label, metric]) => `<li><strong>${escapeHtml(label)}</strong>：${escapeHtml(metric.definition)} <span class="muted">来源 ${escapeHtml(metric.source)}</span></li>`).join("") : "";
  const metrics = summary.contractVersion === "2" ? `
      <div><span class="muted">成员首次登录</span><strong>${escapeHtml(`${summary.progress.members.firstLoginCompleted ?? "—"} / ${summary.progress.members.total ?? "—"} · ${activationStateLabel(summary.progress.members)}`)}</strong></div>
      <div><span class="muted">导入完成 / 结果待核实</span><strong>${escapeHtml(`${summary.progress.imports.completed ?? "—"} / ${summary.progress.imports.outcomeUnknown ?? "—"}`)}</strong></div>
      <div><span class="muted">体检完成 / 失败</span><strong>${escapeHtml(`${summary.progress.checks.completed ?? "—"} / ${summary.progress.checks.failed ?? "—"}`)}</strong></div>
      <div><span class="muted">复核完成 / 待审</span><strong>${escapeHtml(`${summary.progress.reviews.completed ?? "—"} / ${summary.progress.reviews.pending ?? "—"}`)}</strong></div>
      <div><span class="muted">首次复核耗时</span><strong>${escapeHtml(`${activationStateLabel(summary.outcomes.firstReview)} · ${summary.outcomes.firstReview.durationMinutes ?? "—"} 分钟`)}</strong></div>
      <div><span class="muted">批次失败率 / 拒绝行比例</span><strong>${escapeHtml(`${activationRate(summary.outcomes.importQuality.failureRate)} / ${activationRate(summary.outcomes.importQuality.rejectionRate)}`)}</strong></div>
      <div><span class="muted">固定运行问题解决率</span><strong>${escapeHtml(`${activationStateLabel(summary.outcomes.issueResolution)} · ${activationRate(summary.outcomes.issueResolution.rate)}`)}</strong></div>
      <div><span class="muted">多人协作</span><strong>${escapeHtml(`${activationStateLabel(summary.outcomes.collaboration)} · ${summary.outcomes.collaboration.humanActors ?? "—"} 位真人`)}</strong></div>
      <div><span class="muted">次周更新</span><strong>${escapeHtml(activationStateLabel(summary.outcomes.nextWeekUpdate))}</strong></div>
      <div><span class="muted">固定运行分母</span><strong>${escapeHtml(summary.outcomes.issueResolution.denominator ?? "—")}</strong></div>` : `
      <div><span class="muted">成员启用</span><strong>${escapeHtml(activationMetric(summary.metrics.members))}</strong></div>
      <div><span class="muted">工作簿启用</span><strong>${escapeHtml(activationMetric(summary.metrics.workbooks))}</strong></div>
      <div><span class="muted">导入</span><strong>${escapeHtml(activationMetric(summary.metrics.imports))}</strong></div>
      <div><span class="muted">复核</span><strong>${escapeHtml(activationMetric(summary.metrics.reviews))}</strong></div>`;
  document.querySelector("#activation-detail").innerHTML = `
    <div class="detail-head"><div><p class="eyebrow">${escapeHtml(item.workspaceSlug)}</p><h3>${escapeHtml(summary.stage)}</h3></div><span class="badge">契约 v${escapeHtml(summary.contractVersion)}</span></div>
    <div class="metric-grid">
      ${metrics}
      <div><span class="muted">来源</span><strong>团队提供</strong></div>
      <div><span class="muted">更新时间</span><strong>${escapeHtml(item.updatedAt)}</strong></div>
    </div>
    ${summary.contractVersion === "2" ? `<details class="activation-note"><summary>逐指标口径与来源</summary><ul>${explanations}</ul></details>` : ""}
    <p class="activation-note">摘要证据覆盖期：${escapeHtml(summary.period.startedAt)} — ${escapeHtml(summary.period.endedAt)} · ${escapeHtml(summary.period.timeZone)}。各指标窗口见口径说明；未知、未完成、失败、不适用和结果待核实保持独立显示；新鲜度以摘要更新时间 ${escapeHtml(summary.updatedAt)} 为准。</p>`;
}

async function loadActivationSummaries(append = false) {
  const status = document.querySelector("#activation-status");
  status.textContent = "正在加载授权摘要……";
  status.className = "status muted";
  try {
    const cursor = append ? activationState.cursor : null;
    const page = await api(`/ops/activation-summaries?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    activationState.items = append ? [...activationState.items, ...(page.items || [])] : (page.items || []);
    activationState.cursor = page.nextCursor || null;
    renderActivationSummaries();
    status.textContent = `已加载 ${activationState.items.length} 条团队提供摘要`;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "摘要加载失败";
    status.className = "status error";
  }
}

async function loadActivationDetail(summaryId) {
  const detail = document.querySelector("#activation-detail");
  detail.className = "empty-state";
  detail.textContent = "正在加载……";
  try {
    renderActivationDetail(await api(`/ops/activation-summaries/${encodeURIComponent(summaryId)}`));
  } catch (error) {
    detail.textContent = error instanceof Error ? error.message : "摘要详情加载失败";
    detail.className = "empty-state error";
  }
}

function requestKey(prefix) {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`;
}

function renderOpportunities() {
  const container = document.querySelector("#opportunity-list");
  container.innerHTML = followUpState.opportunities.length ? followUpState.opportunities.map((item) => `
    <article class="activation-row">
      <span><strong>${escapeHtml(item.workspaceSlug)}</strong><small>${escapeHtml(item.reason)} · ${escapeHtml(item.period.startedAt.slice(0, 10))}</small></span>
      <span class="badge">${escapeHtml(item.freshness)} · 来源 v${escapeHtml(item.sourceContractVersion)}</span>
      <span><button class="ghost opportunity-summary" data-summary-id="${escapeHtml(item.summaryId)}">查看摘要</button><button class="ghost opportunity-create" data-opportunity-id="${escapeHtml(item.opportunityId)}">创建事项</button></span>
    </article>`).join("") : `<div class="empty-state compact">没有可操作的新鲜机会。</div>`;
  container.querySelectorAll(".opportunity-create").forEach((button) => button.addEventListener("click", () => void createFollowUp(button.dataset.opportunityId)));
  container.querySelectorAll(".opportunity-summary").forEach((button) => button.addEventListener("click", () => void locateSummary(button.dataset.summaryId)));
  document.querySelector("#opportunity-next").hidden = !followUpState.opportunityCursor;
}

function renderFollowUps() {
  const container = document.querySelector("#followup-list");
  container.innerHTML = followUpState.items.length ? followUpState.items.map((item) => `
    <article class="activation-row followup-card">
      <span><strong>${escapeHtml(item.workspaceSlug)} · ${escapeHtml(item.reason)}</strong><small>${item.sourceAvailable ? `来源 v${escapeHtml(item.sourceContractVersion)} · ${escapeHtml(item.sourceFreshness)} · ${escapeHtml(item.sourceUpdatedAt)}` : "来源已撤回，仅保留最小处理历史"}</small><small>负责人：${escapeHtml(item.ownerSubject || "未认领")} · 到期检查：${escapeHtml(item.dueCheckAt || "未设置")}</small>${item.result ? `<small>处理结果：${escapeHtml(item.result)}</small>` : ""}</span>
      <span class="badge">${escapeHtml(item.status)} · v${escapeHtml(item.version)}</span>
      <span>${item.sourceAvailable ? `<button class="ghost followup-summary" data-summary-id="${escapeHtml(item.summaryId)}">查看摘要</button><button class="ghost followup-propose" data-id="${escapeHtml(item.followUpId)}">建议认领</button>` : ""}${item.status !== "resolved" && item.status !== "dismissed" && item.ownerSubject ? `<button class="ghost followup-takeover" data-id="${escapeHtml(item.followUpId)}" data-version="${escapeHtml(item.version)}">人工接管</button>` : ""}${item.nextStep === "claim" ? `<button class="ghost followup-claim" data-id="${escapeHtml(item.followUpId)}" data-version="${escapeHtml(item.version)}">认领</button>` : item.nextStep === "none" ? "" : `<form class="followup-update" data-id="${escapeHtml(item.followUpId)}" data-version="${escapeHtml(item.version)}"><label>状态<select name="status"><option value="waiting">待检查</option><option value="resolved">已完成</option><option value="dismissed">不再跟进</option></select></label><label>到期检查<input name="dueCheckAt" type="datetime-local" value="${escapeHtml(item.dueCheckAt?.slice(0, 16) || "")}" /></label><label>处理结果<textarea name="result" maxlength="2000" required>${escapeHtml(item.result || "")}</textarea></label><button type="submit">保存</button><button type="button" class="ghost followup-propose-update">提议更新</button></form>`}</span>
    </article>`).join("") : `<div class="empty-state compact">队列为空。</div>`;
  container.querySelectorAll(".followup-claim").forEach((button) => button.addEventListener("click", () => void claimFollowUp(button.dataset.id, Number(button.dataset.version))));
  container.querySelectorAll(".followup-propose").forEach((button) => button.addEventListener("click", () => void proposeFollowUp(button.dataset.id)));
  container.querySelectorAll(".followup-takeover").forEach((button) => button.addEventListener("click", () => void takeoverFollowUp(button.dataset.id, Number(button.dataset.version))));
  container.querySelectorAll(".followup-summary").forEach((button) => button.addEventListener("click", () => void locateSummary(button.dataset.summaryId)));
  container.querySelectorAll(".followup-update").forEach((form) => form.addEventListener("submit", (event) => { event.preventDefault(); void updateFollowUp(form); }));
  container.querySelectorAll(".followup-propose-update").forEach((button) => button.addEventListener("click", () => void proposeUpdateFollowUp(button.closest("form"))));
  document.querySelector("#followup-next").hidden = !followUpState.cursor;
}

async function locateSummary(summaryId) {
  document.querySelector('[data-view="activation"]').click();
  await loadActivationDetail(summaryId);
}

async function loadOpportunities(append = false) {
  const cursor = append ? followUpState.opportunityCursor : null;
  const page = await api(`/ops/activation-opportunities?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  followUpState.opportunities = append ? [...followUpState.opportunities, ...(page.items || [])] : (page.items || []);
  followUpState.opportunityCursor = page.nextCursor || null;
  renderOpportunities();
  document.querySelector("#opportunity-status").textContent = `已加载 ${followUpState.opportunities.length} 个机会`;
}

async function loadQueue(append = false) {
  const cursor = append ? followUpState.cursor : null;
  const page = await api(`/ops/follow-ups?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  followUpState.items = append ? [...followUpState.items, ...(page.items || [])] : (page.items || []);
  followUpState.cursor = page.nextCursor || null;
  renderFollowUps();
  document.querySelector("#followup-status").textContent = `已加载 ${followUpState.items.length} 个内部事项`;
}

async function loadFollowUps() {
  try { await Promise.all([loadOpportunities(), loadQueue()]); }
  catch (error) {
    const message = error instanceof Error ? error.message : "机会与队列加载失败";
    document.querySelector("#opportunity-status").textContent = message;
    document.querySelector("#followup-status").textContent = message;
  }
}

async function createFollowUp(opportunityId) {
  try {
    await api("/ops/follow-ups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ opportunityId, dueCheckAt: null, idempotencyKey: requestKey("ops-create") }) });
    await loadFollowUps();
  } catch (error) { document.querySelector("#opportunity-status").textContent = error instanceof Error ? error.message : "创建失败"; }
}

async function claimFollowUp(followUpId, expectedVersion) {
  try {
    await api(`/ops/follow-ups/${encodeURIComponent(followUpId)}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion, leaseSeconds: 900, idempotencyKey: requestKey("ops-claim") }) });
    await loadQueue();
  } catch (error) { document.querySelector("#followup-status").textContent = error instanceof Error ? error.message : "认领失败"; }
}

async function updateFollowUp(form) {
  const fields = new FormData(form);
  const dueCheckAt = fields.get("dueCheckAt");
  try {
    await api(`/ops/follow-ups/${encodeURIComponent(form.dataset.id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: Number(form.dataset.version), status: fields.get("status"), dueCheckAt: dueCheckAt ? new Date(dueCheckAt).toISOString() : null, result: String(fields.get("result") || "").trim(), idempotencyKey: requestKey("ops-update") }) });
    await loadQueue();
  } catch (error) { document.querySelector("#followup-status").textContent = error instanceof Error ? error.message : "更新失败"; }
}

async function proposeFollowUp(followUpId) {
  const item = followUpState.items.find((row) => row.followUpId === followUpId);
  if (!item) return;
  const rationale = window.prompt("建议依据（仅写运营摘要，不含案件正文）", `摘要显示 ${item.reason}`);
  if (!rationale) return;
  try {
    await api("/ops/proposals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      followUpId, followUpVersion: item.version, summaryUpdatedAt: item.sourceUpdatedAt,
      action: { type: "follow_up.claim", leaseSeconds: 900 }, rationale,
      expectedResult: "内部事项由执行人认领", triggerReason: "fresh_activation_opportunity",
      inputSummary: `${item.reason} / ${item.period.startedAt.slice(0, 10)}`, idempotencyKey: requestKey("ops-proposal"),
    }) });
    document.querySelector('[data-view="proposal"]').click();
  } catch (error) { document.querySelector("#followup-status").textContent = error instanceof Error ? error.message : "提交建议失败"; }
}

async function proposeUpdateFollowUp(form) {
  if (!form) return;
  const item = followUpState.items.find((row) => row.followUpId === form.dataset.id);
  if (!item) return;
  const fields = new FormData(form);
  const status = String(fields.get("status") || "");
  const result = String(fields.get("result") || "").trim() || null;
  if (status !== "waiting" && !result) { document.querySelector("#followup-status").textContent = "结束事项需填写结果"; return; }
  const rationale = window.prompt("更新建议依据（不含案件正文）");
  if (!rationale) return;
  const dueCheckAt = fields.get("dueCheckAt");
  try {
    await api("/ops/proposals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      followUpId: item.followUpId, followUpVersion: item.version, summaryUpdatedAt: item.sourceUpdatedAt,
      action: { type: "follow_up.update", status, dueCheckAt: dueCheckAt ? new Date(dueCheckAt).toISOString() : null, result },
      rationale, expectedResult: `内部事项更新为 ${status}`, triggerReason: "manual_support_review",
      inputSummary: `${item.reason} / ${item.period.startedAt.slice(0, 10)}`, idempotencyKey: requestKey("ops-proposal-update"),
    }) });
    document.querySelector('[data-view="proposal"]').click();
  } catch (error) { document.querySelector("#followup-status").textContent = error instanceof Error ? error.message : "提交建议失败"; }
}

async function takeoverFollowUp(followUpId, expectedVersion) {
  const reason = window.prompt("接管理由（原持有人的租约将立即失效）");
  if (!reason) return;
  try {
    await api(`/ops/follow-ups/${encodeURIComponent(followUpId)}/takeover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion, leaseSeconds: 900, reason, idempotencyKey: requestKey("ops-takeover") }) });
    await Promise.all([loadQueue(), loadProposals()]);
  } catch (error) { document.querySelector("#followup-status").textContent = error instanceof Error ? error.message : "接管失败"; }
}

function renderProposals() {
  const container = document.querySelector("#proposal-list");
  container.innerHTML = proposalState.items.length ? proposalState.items.map((item) => `
    <article class="activation-row followup-card">
      <span><strong>${escapeHtml(item.followUpId)}</strong><small>动作：${escapeHtml(JSON.stringify(item.action))} · 事项 v${escapeHtml(item.followUpVersion)} · 摘要 ${escapeHtml(item.summaryUpdatedAt)}</small><small>动作摘要：${escapeHtml(item.actionDigest)}</small><small>依据：${escapeHtml(item.rationale)}</small><small>预期：${escapeHtml(item.expectedResult)}</small><small>发起：${escapeHtml(item.proposerSubject)} · agent：${escapeHtml(item.agentId || "无")}</small>${item.reviewReason ? `<small>审阅：${escapeHtml(item.reviewReason)}</small>` : ""}${item.toolResult ? `<small>工具结果：${escapeHtml(item.toolResult.code)} · 事项 v${escapeHtml(item.actionFollowUpVersion || "—")}</small>` : ""}</span>
      <span class="badge">${escapeHtml(item.status)} · v${escapeHtml(item.version)}</span>
      <span>${item.status === "pending" ? `<button class="ghost proposal-review" data-id="${escapeHtml(item.proposalId)}" data-decision="approve">批准</button><button class="ghost proposal-review" data-id="${escapeHtml(item.proposalId)}" data-decision="reject">拒绝</button>` : ""}${item.status === "approved" || item.status === "executing" ? `<button class="ghost proposal-execute" data-id="${escapeHtml(item.proposalId)}">${item.status === "executing" ? "恢复执行" : "执行"}</button>` : ""}</span>
    </article>`).join("") : `<div class="empty-state compact">暂无建议。</div>`;
  container.querySelectorAll(".proposal-review").forEach((button) => button.addEventListener("click", () => void reviewProposal(button.dataset.id, button.dataset.decision)));
  container.querySelectorAll(".proposal-execute").forEach((button) => button.addEventListener("click", () => void executeProposal(button.dataset.id)));
  document.querySelector("#proposal-next").hidden = !proposalState.cursor;
}

async function loadProposals(append = false) {
  try {
    const cursor = append ? proposalState.cursor : null;
    const page = await api(`/ops/proposals?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    proposalState.items = append ? [...proposalState.items, ...(page.items || [])] : (page.items || []);
    proposalState.cursor = page.nextCursor || null;
    renderProposals();
    document.querySelector("#proposal-status").textContent = `已加载 ${proposalState.items.length} 条建议`;
  } catch (error) { document.querySelector("#proposal-status").textContent = error instanceof Error ? error.message : "加载失败"; }
}

async function reviewProposal(proposalId, decision) {
  const item = proposalState.items.find((row) => row.proposalId === proposalId);
  if (!item) return;
  const reason = window.prompt(decision === "approve" ? "批准理由" : "拒绝理由");
  if (!reason) return;
  try {
    await api(`/ops/proposals/${encodeURIComponent(proposalId)}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: item.version, actionDigest: item.actionDigest, decision, reason, idempotencyKey: requestKey("ops-review") }) });
    await loadProposals();
  } catch (error) { document.querySelector("#proposal-status").textContent = error instanceof Error ? error.message : "审阅失败"; }
}

async function executeProposal(proposalId) {
  const item = proposalState.items.find((row) => row.proposalId === proposalId);
  if (!item) return;
  try {
    await api(`/ops/proposals/${encodeURIComponent(proposalId)}/execute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: item.version, idempotencyKey: requestKey("ops-execute") }) });
    await loadProposals();
    await loadQueue();
  } catch (error) { document.querySelector("#proposal-status").textContent = error instanceof Error ? error.message : "执行失败"; }
}

function renderAutonomy() {
  const container = document.querySelector("#autonomy-list");
  container.innerHTML = autonomyState.policies.length ? autonomyState.policies.map((item) => `
    <article class="activation-row followup-card"><span><strong>${escapeHtml(item.agentSubject)} / ${escapeHtml(item.workspaceSlug)}</strong><small>动作：${escapeHtml(item.actions.join(", ") || "无")}</small><small>更新人：${escapeHtml(item.updatedBySubject)} · ${escapeHtml(item.updatedAt)}</small></span><span class="badge">${escapeHtml(item.status)} · v${escapeHtml(item.version)}</span><span>${item.status !== "revoked" ? `<button class="ghost autonomy-status-change" data-id="${escapeHtml(item.policyId)}" data-status="${item.status === "paused" ? "active" : "paused"}">${item.status === "paused" ? "恢复" : "暂停"}</button><button class="ghost autonomy-status-change" data-id="${escapeHtml(item.policyId)}" data-status="revoked">撤权</button>` : ""}</span></article>`).join("") : `<div class="empty-state compact">尚未配置 agent 自治范围。</div>`;
  container.querySelectorAll(".autonomy-status-change").forEach((button) => button.addEventListener("click", () => void changeAutonomyStatus(button.dataset.id, button.dataset.status)));
  document.querySelector("#autonomy-history").innerHTML = autonomyState.history.length ? autonomyState.history.map((item) => `
    <article class="activation-row"><span><strong>${escapeHtml(item.event)}</strong><small>${escapeHtml(item.policyId)} · v${escapeHtml(item.version)} · ${escapeHtml(item.occurredAt)}</small><small>操作者：${escapeHtml(item.actorSubject)} · 原因：${escapeHtml(item.reason)}</small></span></article>`).join("") : `<div class="empty-state compact">暂无操作历史。</div>`;
}

async function loadAutonomy() {
  try {
    const [policies, history] = await Promise.all([api("/ops/autonomy/policies"), api("/ops/autonomy/history")]);
    autonomyState.policies = policies.items || [];
    autonomyState.history = history.items || [];
    renderAutonomy();
    document.querySelector("#autonomy-status").textContent = `已加载 ${autonomyState.policies.length} 条授权`;
  } catch (error) { document.querySelector("#autonomy-status").textContent = error instanceof Error ? error.message : "加载授权失败"; }
}

async function saveAutonomy(fields) {
  const agentSubject = String(fields.get("agentSubject") || "").trim();
  const workspaceSlug = String(fields.get("workspaceSlug") || "").trim();
  const actions = fields.getAll("actions").map(String);
  const previous = autonomyState.policies.find((item) => item.agentSubject === agentSubject && item.workspaceSlug === workspaceSlug);
  try {
    await api("/ops/autonomy/policies", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentSubject, workspaceSlug, actions, expectedVersion: previous?.version ?? null, idempotencyKey: requestKey("ops-autonomy-config") }) });
    await loadAutonomy();
    document.querySelector("#autonomy-form-status").textContent = "已保存";
  } catch (error) { document.querySelector("#autonomy-form-status").textContent = error instanceof Error ? error.message : "保存失败"; }
}

async function changeAutonomyStatus(policyId, status) {
  const item = autonomyState.policies.find((row) => row.policyId === policyId);
  if (!item) return;
  const reason = window.prompt(status === "active" ? "恢复原因" : status === "paused" ? "暂停原因" : "撤权原因");
  if (!reason) return;
  try {
    await api(`/ops/autonomy/policies/${encodeURIComponent(policyId)}/status`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: item.version, status, reason, idempotencyKey: requestKey("ops-autonomy-status") }) });
    await loadAutonomy();
  } catch (error) { document.querySelector("#autonomy-status").textContent = error instanceof Error ? error.message : "状态变更失败"; }
}

async function loadAgentRuns() {
  const status = document.querySelector("#agent-runs-status");
  try {
    const page = await api("/ops/agent-runs");
    agentRunState.items = page.items || [];
    status.textContent = `最近 ${agentRunState.items.length} 条运行报告；不提供在线状态探测。`;
    const container = document.querySelector("#agent-runs-list");
    container.innerHTML = agentRunState.items.length ? agentRunState.items.map((item) => `
      <article class="activation-row followup-card"><span><strong>${escapeHtml(item.agentSubject)} / ${escapeHtml(item.workspaceSlug)}</strong>
        <small>运行键：${escapeHtml(item.runKey)} · 最后上报：${escapeHtml(item.updatedAt)}</small>
        <small>已确认动作：${escapeHtml(item.actionsCompleted)} · 重试：${escapeHtml(item.retryCount)}${item.lastErrorCode ? ` · 最近错误：${escapeHtml(item.lastErrorCode)}` : ""}</small>
        <small>下次检查：${escapeHtml(item.dueCheckAt || "未安排")} · 待核实动作：${escapeHtml(item.pendingAction?.tool || "无")}</small></span>
        <span class="badge">${escapeHtml(item.status === "running" ? "上次报告：执行中（在线未知）" : item.status)} · v${escapeHtml(item.version)}</span>
        <button class="ghost agent-run-takeover">查看跟进与人工接管</button></article>`).join("") : `<div class="empty-state compact">尚无 agent 运行报告。</div>`;
    container.querySelectorAll(".agent-run-takeover").forEach((button) => button.addEventListener("click", () => document.querySelector('[data-view="followup"]').click()));
  } catch (error) { status.textContent = error instanceof Error ? error.message : "加载运行报告失败"; }
}

function renderAuth() {
  const slot = document.querySelector("#auth-slot");
  if (user) {
    slot.innerHTML = `<div class="identity"><span>${escapeHtml(user.profile?.email || user.profile?.sub || "运营账号")}</span><button id="logout" class="ghost">退出</button></div>`;
    document.querySelector("#logout").addEventListener("click", () => void signOutOps(userManager, user).finally(() => window.location.replace(import.meta.env.BASE_URL)));
    return;
  }
  const label = config.issuer && config.clientId ? "运营登录" : "未配置 OIDC";
  slot.innerHTML = `<button id="login" class="primary" ${config.issuer && config.clientId ? "" : "disabled"}>${label}</button>`;
  document.querySelector("#login").addEventListener("click", () => void userManager?.signinRedirect());
}

/** 同 api()，但不抛 HTTP 错误：返回状态码与原始响应体，供逐字展示。 */
async function apiRaw(path, options = {}) {
  const headers = new Headers(options.headers);
  if (user?.access_token) headers.set("authorization", `Bearer ${user.access_token}`);
  headers.set("accept", "application/json");
  try {
    const response = await fetch(`${config.apiBase}${path}`, { ...options, headers });
    return { ok: response.ok, status: response.status, text: await response.text() };
  } catch (error) {
    return { ok: false, status: "network", text: error instanceof Error ? error.message : String(error) };
  }
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (user?.access_token) headers.set("authorization", `Bearer ${user.access_token}`);
  headers.set("accept", "application/json");
  const response = await fetch(`${config.apiBase}${path}`, { ...options, headers });
  if (!response.ok) {
    let detail = "请求失败";
    try {
      const body = await response.json();
      detail = body?.error?.message || body?.error?.code || detail;
    } catch {
      // 保留通用错误。
    }
    throw new Error(`${response.status}: ${detail}`);
  }
  return response.json();
}

const workspaceSearchState = {
  query: "",
  status: "active",
  nextCursor: null,
  results: [],
};

function renderResults(results) {
  const container = document.querySelector("#results");
  if (!results.length) {
    container.innerHTML = `<div class="empty-state">没有找到匹配项。</div>`;
    return;
  }
  container.innerHTML = results.map((result, index) => {
    const isWorkspace = result.kind === "workspace";
    const title = isWorkspace ? result.workspace.name : result.kind === "billing_account" ? result.billing_account.name : result.subject;
    const subtitle = isWorkspace
      ? `${result.workspace.slug} · ${result.applied_plan_name || "无 applied 计划"}`
      : result.kind === "billing_account"
        ? `${result.billing_account.account_key} · ${result.workspace_count} 个工作区`
        : `${result.workspace_slugs?.length || 0} 个工作区`;
    const slug = isWorkspace ? result.workspace.slug : result.workspace_slugs?.[0];
    return `<button class="result" data-index="${index}" data-slug="${escapeHtml(slug || "")}">
      <span class="result-kind">${escapeHtml(result.kind)}</span><strong>${escapeHtml(title)}</strong><span class="muted">${escapeHtml(subtitle)}</span>
    </button>`;
  }).join("");
  container.querySelectorAll(".result").forEach((button) => {
    button.addEventListener("click", () => {
      const slug = button.dataset.slug;
      if (slug) void loadWorkspace(slug);
    });
  });
}

async function search(query = "", { append = false } = {}) {
  const status = document.querySelector("#search-status");
  const more = document.querySelector("#workspace-search-more");
  const statusFilter = document.querySelector("#workspace-status-filter")?.value || "active";
  status.textContent = "正在查询……";
  status.className = "status muted";
  if (more) more.disabled = true;
  try {
    const params = new URLSearchParams({ q: query.trim(), limit: "25", workspaceStatus: statusFilter });
    if (append && workspaceSearchState.nextCursor) params.set("workspaceCursor", workspaceSearchState.nextCursor);
    const result = await api(`/ops/quota/search?${params.toString()}`);
    const incoming = result.results || [];
    workspaceSearchState.query = query;
    workspaceSearchState.status = statusFilter;
    workspaceSearchState.results = append ? [...workspaceSearchState.results, ...incoming] : incoming;
    workspaceSearchState.nextCursor = result.workspace_next_cursor || null;
    renderResults(workspaceSearchState.results);
    status.textContent = workspaceSearchState.nextCursor
      ? `已加载 ${workspaceSearchState.results.length} 个结果，还有更多工作区`
      : `共 ${workspaceSearchState.results.length} 个结果`;
    if (more) {
      more.hidden = !workspaceSearchState.nextCursor;
      more.disabled = false;
    }
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "查询失败";
    status.className = "status error";
    if (!append) {
      workspaceSearchState.results = [];
      workspaceSearchState.nextCursor = null;
      renderResults([]);
    }
    if (more) {
      more.hidden = !workspaceSearchState.nextCursor;
      more.disabled = false;
    }
  }
}

function valueOrDash(value) {
  return value === null || value === undefined || value === "" ? "—" : escapeHtml(value);
}

function sourceLine(source, copy) {
  const window = `${(source.effectiveFrom || "").slice(0, 10)} → ${source.effectiveUntil ? source.effectiveUntil.slice(0, 10) : copy.noExpiry}`;
  const extra = [];
  if (source.reason) extra.push(`${copy.reason}${source.reason}`);
  if (source.operatorSubject) extra.push(`${copy.operator}${source.operatorSubject.slice(0, 16)}…`);
  const revokedTag = source.revoked ? ` · <em class="status-error">${copy.revoked}</em>` : "";
  const revokeButton = source.kind === "grant" && !source.revoked
    ? ` <button class="ghost gift-revoke" data-grant-id="${escapeHtml(source.sourceId)}">${copy.revoke}</button>`
    : "";
  return `<li><strong>${escapeHtml(source.label)}</strong> <span class="muted">[${escapeHtml(copy.sourceKind[source.kind] || source.kind)}]</span>${revokedTag}<span class="muted"> · ${escapeHtml(window)}</span>${extra.length ? `<div class="muted">${escapeHtml(extra.join(" · "))}</div>` : ""}${revokeButton}</li>`;
}

function renderProjectionVerification(projection, copy) {
  if (!projection) return `<div class="muted">${copy.noVerification}</div>`;
  const ws = projection.workspace;
  const wsLine = ws ? `<div class="muted">${copy.workspaceProjection}${escapeHtml(copy.projectionState[ws.state] || ws.state)}${ws.revisionNumber !== null ? ` · ${copy.projectionRevision} v${escapeHtml(String(ws.revisionNumber))}` : ""}${ws.matchesExpected === false ? ` · ${copy.snapshotMismatch}` : ""}${ws.confirmedUntil ? ` · ${copy.confirmedUntil} ${escapeHtml(ws.confirmedUntil.slice(0, 19))}` : ""}</div>` : "";
  const rows = (projection.collections || []).map((item) => {
    // "可读"只由 read 双侧成立决定（与 reader gate 同口径）；browse/search 交集
    // 如实展示为"仅目录可见"，绝不冒充可读。
    const parts = [`${copy.published} ${valueOrDash(item.publishedItems)}`, `${copy.readable} ${valueOrDash(item.readableItems)}`];
    if (item.metadataItems) parts.push(`${copy.metadataOnly} ${escapeHtml(String(item.metadataItems))}`);
    if (item.blockedItems) parts.push(`${copy.blocked} ${escapeHtml(String(item.blockedItems))}`);
    const sources = (item.sources || []).map((s) => {
      if (s.valid) return `${escapeHtml(s.sourceId)} ✓`;
      if (s.reason === "read_denied") return `${escapeHtml(s.sourceId)} ⚠ ${escapeHtml(copy.blockedReason[s.reason] || s.reason || "")}`;
      return `${escapeHtml(s.sourceId)} ✗ ${escapeHtml(copy.blockedReason[s.reason] || s.reason || "")}`;
    }).join(copy.separator);
    return `<li><span>${escapeHtml(item.label || item.key)}</span><span class="muted">${parts.map((part) => escapeHtml(part)).join(" · ")}${sources ? ` · ${sources}` : ""}</span></li>`;
  }).join("");
  return `<div><span class="badge ${projection.verdict === "ok" ? "success" : "muted-badge"}">${escapeHtml(copy.verdict[projection.verdict] || projection.verdict)}</span> <span class="muted">${escapeHtml(projection.checkedAt || "")}</span></div>${wsLine}<ul class="timeline">${rows || `<li class="muted">${copy.noVerificationData}</li>`}</ul>`;
}

function renderAiStatus(ai, copy) {
  if (!ai || ai.ledger !== "ok") return `<div class="muted">${copy.noAiLedger}</div>`;
  const stuck = typeof ai.stuckReservations === "number" && ai.stuckReservations > 0 ? `<div class="status error">${escapeHtml(copy.stuck(ai.stuckReservations))}</div>` : "";
  return `<div class="metric-grid">
      <div><span class="muted">${copy.aiBalances}</span><strong>${valueOrDash(ai.consumableAllowance)} / ${valueOrDash(ai.reserved)} / ${valueOrDash(ai.settled)}</strong></div>
      <div><span class="muted">${copy.aiOtherBalances}</span><strong>${valueOrDash(ai.suspended)} / ${valueOrDash(ai.terminated)} / ${valueOrDash(ai.expired)}</strong></div>
    </div>${stuck}`;
}

function renderProductEntitlement(product, copy) {
  if (!product) return `<div class="empty-state compact">${copy.notLoaded}</div>`;
  const labels = productEntitlementLabels(product, copy);
  const sources = (product.content?.sources || []).map((source) => sourceLine(source, copy)).join("");
  return `<div class="metric-grid">
      <div><span class="muted">${copy.scope}</span><strong>${escapeHtml(labels.summary)}</strong></div>
      <div><span class="muted">${copy.projection}</span><strong>${escapeHtml(labels.projection)}</strong></div>
      <div><span class="muted">${copy.revision}</span><strong>v${escapeHtml(String(product.revision ?? "—"))} · ${copy.resolver} ${escapeHtml(product.resolverVersion || "—")}</strong></div>
      <div><span class="muted">${copy.capacity}</span><strong>${escapeHtml(product.resource?.appliedPlanName || copy.resourceStatus.unknown)} · ${escapeHtml(labels.resourceStatus)}</strong></div>
    </div>
    <h4>${copy.sources}</h4>
    <ul class="timeline">${sources || `<li class="muted">${copy.noSource}</li>`}</ul>
    <h4>${copy.verification}</h4>
    ${renderProjectionVerification(product.content?.projection, copy)}
    <h4>${copy.aiSettlement}</h4>
    ${renderAiStatus(product.ai, copy)}
    <form id="product-assign" class="search-form">
      <input name="billingAccountKey" placeholder="${copy.billingAccount}" required />
      <input name="productPlanRevisionId" placeholder="product_plan_revision:…" required />
      <input name="reason" placeholder="${copy.assignReason}" required />
      <button type="submit">${copy.assign}</button>
    </form>
    <p id="product-assign-status" class="status muted"></p>
    <h4>${copy.gift}</h4>
    <form id="product-gift" class="search-form">
      <input name="label" placeholder="${copy.giftName}" required maxlength="80" />
      <input name="collections" placeholder="${copy.collections}" required />
      <input name="actions" placeholder="${copy.actions} (browse,search,read,cite,export)" required />
      <label>${copy.start}<input name="effectiveFrom" type="datetime-local" required /></label>
      <label>${copy.end}<input name="effectiveUntil" type="datetime-local" /></label>
      <input name="reason" placeholder="${copy.giftReason}" required maxlength="500" />
      <button type="submit">${copy.grant}</button>
    </form>
    <p id="product-gift-status" class="status muted"></p>
    <h4>${copy.repair}</h4>
    <div id="repair-preview" class="muted">${copy.repairHint}</div>
    <form id="product-repair" class="search-form">
      <input name="reason" placeholder="${copy.repairReason}" required maxlength="500" />
      <button type="submit">${copy.retry}</button>
    </form>
    <p id="product-repair-status" class="status muted"></p>`;
}

let giftGrantAttempt = null;
let repairAttempt = null;
let repairPreviewState = null;

function entitlementError(error, copy, fallback) {
  return copy.lang === "zh-CN" && error instanceof Error ? error.message : fallback;
}

async function grantGift(slug, fields, copy) {
  const status = document.querySelector("#product-gift-status");
  const body = {
    workspaceSlug: slug,
    label: String(fields.get("label") || ""),
    collections: commaValues(fields.get("collections")).map((key) => ({ key, label: key })),
    actions: commaValues(fields.get("actions")),
    effectiveFrom: new Date(fields.get("effectiveFrom")).toISOString(),
    effectiveUntil: fields.get("effectiveUntil") ? new Date(fields.get("effectiveUntil")).toISOString() : null,
    reason: String(fields.get("reason") || ""),
  };
  const fingerprint = JSON.stringify(body);
  if (!giftGrantAttempt || giftGrantAttempt.fingerprint !== fingerprint) {
    giftGrantAttempt = { fingerprint, idempotencyKey: `gift-${slug}-${Date.now()}` };
  }
  status.textContent = copy.granting;
  try {
    await api("/ops/product-entitlements/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, idempotencyKey: giftGrantAttempt.idempotencyKey }),
    });
    status.textContent = copy.granted;
    giftGrantAttempt = null;
    await loadWorkspace(slug);
  } catch (error) {
    status.textContent = entitlementError(error, copy, copy.grantError);
    status.className = "status error";
  }
}

async function revokeGift(slug, grantId, copy) {
  const status = document.querySelector("#product-gift-status");
  const reason = window.prompt(copy.revokeReason);
  if (!reason) return;
  status.textContent = copy.revoking;
  try {
    await api("/ops/product-entitlements/grants/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceSlug: slug, grantId, reason, idempotencyKey: `gift-revoke-${grantId}-${Date.now()}` }),
    });
    status.textContent = copy.revokedRefresh;
    await loadWorkspace(slug);
  } catch (error) {
    status.textContent = entitlementError(error, copy, copy.revokeError);
    status.className = "status error";
  }
}

async function loadRepairPreview(slug, copy) {
  const container = document.querySelector("#repair-preview");
  if (!container) return;
  try {
    const preview = await api(`/ops/product-entitlements/workspaces/${encodeURIComponent(slug)}/delivery-preview`);
    repairPreviewState = preview;
    container.innerHTML = `<div class="metric-grid">
      <div><span class="muted">${copy.currentSnapshot}</span><strong>v${escapeHtml(String(preview.current?.revision ?? "—"))}</strong></div>
      <div><span class="muted">${copy.targetRevision}</span><strong class="mono">${escapeHtml(preview.boundRevisionId || copy.noBoundProduct)}</strong></div>
      <div><span class="muted">${copy.targetScope}</span><strong>${escapeHtml(preview.target ? productEntitlementLabels(preview.target, copy).summary : "—")}</strong></div>
    </div>`;
  } catch (error) {
    repairPreviewState = null;
    container.textContent = entitlementError(error, copy, copy.previewError);
  }
}

async function repairDelivery(slug, copy) {
  const status = document.querySelector("#product-repair-status");
  if (!repairPreviewState) await loadRepairPreview(slug, copy);
  const reason = String(new FormData(document.querySelector("#product-repair")).get("reason") || "");
  const body = {
    workspaceSlug: slug,
    reason,
    idempotencyKey: repairAttempt?.fingerprint === `${slug}:${repairPreviewState?.current?.revision}` && repairAttempt
      ? repairAttempt.idempotencyKey
      : `repair-${slug}-${Date.now()}`,
    expectedCurrentRevision: repairPreviewState?.current?.revision ?? null,
  };
  repairAttempt = { fingerprint: `${slug}:${body.expectedCurrentRevision}`, idempotencyKey: body.idempotencyKey };
  status.textContent = copy.retrying;
  try {
    const result = await api(`/ops/product-entitlements/workspaces/${encodeURIComponent(slug)}/delivery-repair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    status.textContent = result.changed ? copy.repaired : copy.repairUnchanged;
    await loadWorkspace(slug);
  } catch (error) {
    status.textContent = entitlementError(error, copy, copy.repairError);
    status.className = "status error";
  }
}

async function loadExceptions() {
  const container = document.querySelector("#exception-list");
  const status = document.querySelector("#exception-status");
  if (!container) return;
  try {
    const result = await api("/ops/product-entitlements/exceptions?limit=20");
    const kindLabel = { delivery_pending: "已确认商业来源未交付", projection_failure: "内容投影故障", ai_settlement_anomaly: "AI 结算异常" };
    container.innerHTML = (result.items || []).map((item) => `<li><strong>${escapeHtml(item.workspaceSlug)}</strong><span class="muted">${item.kinds.map((kind) => escapeHtml(kindLabel[kind] || kind)).join("、")}</span><span class="muted">快照 v${escapeHtml(String(item.detail?.currentRevision ?? "—"))}</span></li>`).join("") || `<li class="muted">没有待处理异常。正常到期与合法 over_limit 不算失败。</li>`;
    status.textContent = `异常队列 ${result.items?.length || 0} 条。`;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "异常队列加载失败";
    status.className = "status error";
  }
}

let quotaActionSubmission = null;

function localDateTimeInputValue(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function quotaCountText(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (value === "unlimited") return "不限";
  return String(value);
}

function renderQuotaActionButtons(view) {
  const actions = availableQuotaOpsActions(view.operator?.capabilities || []);
  if (!actions.length) {
    return `<div class="empty-state compact">当前运营 capability 没有可执行配额动作；读取与审计结果不受影响。</div>`;
  }
  return actions.map((action) => `<button type="button" class="quota-action-choice" data-action-kind="${escapeHtml(action.kind)}">
    <strong>${escapeHtml(action.label)}</strong><span class="muted">${escapeHtml(action.description)}</span><code>${escapeHtml(action.capability)}</code>
  </button>`).join("");
}

function renderQuotaActionForm(view, context, kind) {
  const action = quotaActionDefinition(kind);
  const container = document.querySelector("#quota-action-form");
  if (!action || !container) return;
  const plans = context?.plans || [];
  const overrideOptions = overrideRuleOptions(view.resources || []);
  const planFields = quotaActionRequiresPlan(kind) ? `
    <label>分配类型
      <select name="assignmentSource">
        <option value="manual">手工赠送</option>
        <option value="contract">合同计划</option>
      </select>
    </label>
    <label>目标计划 revision
      <select name="planRevision" required>
        ${plans.map((plan) => `<option value="${escapeHtml(plan.id)}">${escapeHtml(plan.plan_name)} · r${escapeHtml(String(plan.revision))}</option>`).join("")}
      </select>
    </label>
    <label>Billing account record
      <input name="billingAccountRecord" value="${escapeHtml(view.operator?.billing_account_record || "")}" placeholder="billing_account:…" required />
    </label>` : "";
  const overrideFields = quotaActionRequiresOverride(kind) ? `
    <label>目标 rule key
      <select name="overrideRuleKey" required>
        ${overrideOptions.map((rule) => `<option value="${escapeHtml(rule.key)}">${escapeHtml(rule.label)}</option>`).join("")}
      </select>
    </label>
    <label class="inline-check"><input name="overrideUnlimited" type="checkbox" /> <span>目标设为不限</span></label>
    <label>目标上限<input name="overrideLimit" type="number" min="0" step="1" /></label>
    <label>到期时间（可选）<input name="overrideExpiresAt" type="datetime-local" /></label>` : "";
  const subscriptionFields = kind === "subscription_end" ? `
    <label>结束状态
      <select name="subscriptionEndStatus">
        <option value="canceled">canceled（取消）</option>
        <option value="paused">paused（暂停）</option>
        <option value="expired">expired（到期）</option>
      </select>
    </label>
    ${view.operator?.current_subscription ? "" : `<p class="form-warning">当前工作区没有可结束的 subscription。</p>`}` : "";
  container.innerHTML = `<form id="quota-action-editor" class="quota-action-editor">
    <div class="quota-action-form-head"><div><strong>${escapeHtml(action.label)}</strong><p class="muted">${escapeHtml(action.description)}</p></div><button type="button" class="ghost" id="quota-action-close">关闭</button></div>
    ${planFields}${overrideFields}${subscriptionFields}
    <label>生效时间<input name="effectiveAt" type="datetime-local" value="${localDateTimeInputValue()}" required /></label>
    <label>客户可见原因<textarea name="customerReason" maxlength="500" required placeholder="向客户解释为什么有此变更"></textarea></label>
    <label>内部原因<textarea name="operatorReason" maxlength="2000" required placeholder="工单、合同或排障依据"></textarea></label>
    <label>幂等 request id<input name="requestId" value="${escapeHtml(newQuotaRequestId())}" maxlength="128" required /></label>
    <button type="submit" class="primary">Fresh preflight 与影响预览</button>
    <p id="quota-action-error" class="status error" role="alert"></p>
    <div id="quota-action-impact"></div>
  </form>`;
  document.querySelector("#quota-action-close")?.addEventListener("click", () => {
    quotaActionSubmission = null;
    container.innerHTML = "";
  });
  document.querySelector("#quota-action-editor")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void preflightQuotaAction(view, action, new FormData(event.currentTarget));
  });
}

function collectQuotaActionDraft(view, action, fields) {
  const input = buildQuotaIntentInput({
    kind: action.kind,
    workspaceRecord: view.operator?.workspace_record,
    billingAccountRecord: String(fields.get("billingAccountRecord") || view.operator?.billing_account_record || ""),
    planRevision: String(fields.get("planRevision") || ""),
    assignmentSource: String(fields.get("assignmentSource") || "manual"),
    subscriptionRecord: view.operator?.current_subscription,
    subscriptionEndStatus: String(fields.get("subscriptionEndStatus") || "canceled"),
    overrideRuleKey: String(fields.get("overrideRuleKey") || ""),
    overrideLimit: String(fields.get("overrideLimit") || ""),
    overrideUnlimited: fields.get("overrideUnlimited") === "on",
    overrideExpiresAt: String(fields.get("overrideExpiresAt") || ""),
  });
  return buildQuotaIntentDraft({
    view,
    action,
    input,
    billingAccountRecord: String(fields.get("billingAccountRecord") || view.operator?.billing_account_record || ""),
    requestId: String(fields.get("requestId") || ""),
    customerReason: String(fields.get("customerReason") || ""),
    operatorReason: String(fields.get("operatorReason") || ""),
    effectiveAt: String(fields.get("effectiveAt") || ""),
  });
}

function quotaActionError(error) {
  return error instanceof Error ? error.message : String(error);
}

function renderQuotaPreflight(preflight, action) {
  const changed = (preflight.resources || []).filter((item) => item.current_limit !== item.target_limit);
  const rows = changed.map((item) => `<div class="quota-diff-row"><span>${escapeHtml(item.label || item.key)}</span><code>${escapeHtml(quotaCountText(item.current_limit))} → ${escapeHtml(quotaCountText(item.target_limit))}</code><small>used ${escapeHtml(quotaCountText(item.used))} · over ${escapeHtml(quotaCountText(item.projected_over_by))}</small></div>`).join("");
  return `<div class="quota-preflight">
    <div class="metric-grid">
      <div><span class="muted">工作区</span><strong>${escapeHtml(preflight.workspace?.name || "")}</strong></div>
      <div><span class="muted">生效时间</span><strong>${escapeHtml((preflight.effective_at || "").slice(0, 19).replace("T", " "))}</strong></div>
      <div><span class="muted">Fresh INFO</span><strong>${escapeHtml((preflight.observed_at || "").slice(0, 19).replace("T", " "))}</strong></div>
      <div><span class="muted">预计超额项</span><strong class="${preflight.overage_count > 0 ? "status-error" : ""}">${escapeHtml(String(preflight.overage_count ?? 0))}</strong></div>
    </div>
    <div class="quota-diff-list">${rows || `<p class="muted">此动作不直接改变额度数值，将影响 ${escapeHtml((preflight.affected_capabilities || []).join("、") || "—")}。</p>`}</div>
    ${action.impact === "high" ? `<label class="inline-check risk-confirm"><input id="quota-risk-confirm" type="checkbox" /> <span>我确认已核对 current/target、fresh usage、预计 overage 和 effective_at；该动作不会删除客户数据。</span></label>` : ""}
    <div class="quota-submit-row"><button type="button" id="quota-action-submit" class="primary" ${action.impact === "high" ? "disabled" : ""}>确认提交审计意图</button><span class="muted">HTTP 202 只表示 intent 已持久化，完成以 operation/native INFO readback 为准。</span></div>
    <div id="quota-intent-status"></div>
  </div>`;
}

async function preflightQuotaAction(view, action, fields) {
  const error = document.querySelector("#quota-action-error");
  const impact = document.querySelector("#quota-action-impact");
  if (!error || !impact) return;
  error.textContent = "";
  impact.innerHTML = `<div class="loading">正在执行 fresh preflight……</div>`;
  try {
    const draft = collectQuotaActionDraft(view, action, fields);
    const preflight = await api("/ops/quota/preflight", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...draft, view: "full" }),
    });
    quotaActionSubmission = { view, action, draft, preflight };
    impact.innerHTML = renderQuotaPreflight(preflight, action);
    document.querySelector("#quota-risk-confirm")?.addEventListener("change", (event) => {
      const submit = document.querySelector("#quota-action-submit");
      if (submit) submit.disabled = !event.currentTarget.checked;
    });
    document.querySelector("#quota-action-submit")?.addEventListener("click", () => void submitQuotaAction());
  } catch (cause) {
    quotaActionSubmission = null;
    impact.innerHTML = "";
    error.textContent = quotaActionError(cause);
  }
}

function renderQuotaIntentStatus(status) {
  const container = document.querySelector("#quota-intent-status");
  if (!container || !status) return;
  container.innerHTML = `<div class="intent-status"><strong>${escapeHtml(status.state)}</strong><span>attempt ${escapeHtml(String(status.attempt_count ?? "—"))} · ${escapeHtml(status.last_error_code || "no error")}</span><code>${escapeHtml(status.id)}</code></div>`;
}

async function submitQuotaAction() {
  const submission = quotaActionSubmission;
  if (!submission) return;
  if (submission.action.impact === "high" && !document.querySelector("#quota-risk-confirm")?.checked) return;
  const error = document.querySelector("#quota-action-error");
  const button = document.querySelector("#quota-action-submit");
  if (error) error.textContent = "";
  if (button) button.disabled = true;
  try {
    const accepted = await api("/ops/quota/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(submission.draft),
    });
    await followQuotaIntent(accepted.id, submission.view.workspace.slug);
  } catch (cause) {
    if (error) error.textContent = quotaActionError(cause);
    if (button) button.disabled = false;
  }
}

async function followQuotaIntent(id, slug) {
  let status = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    status = await api(`/ops/quota/intents/${encodeURIComponent(id)}`);
    renderQuotaIntentStatus(status);
    if (intentTerminal(status.state)) break;
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
  }
  if (slug) await loadWorkspace(slug);
}

function renderDetail(view, timeline, product, quotaContext) {
  const copy = entitlementCopy(document.cookie);
  document.querySelector("#detail-badge").textContent = view.workspace.slug;
  const resources = (view.resources || []).map((resource) => {
    // usage.used/usage.limit 才是真实字段；unlimited 只报 used，used=null 表示账本不可信。
    const { used, limit, unlimited } = usageNumbers(resource.usage);
    return `<div class="resource-row"><span>${escapeHtml(resource.label || resource.resource || "资源")}</span><strong>${valueOrDash(used)} / ${unlimited ? "不限" : valueOrDash(limit)}</strong></div>`;
  }).join("");
  const events = (timeline?.items || []).slice(0, 8).map((item) => `
    <li><time>${valueOrDash(timelineTime(item.occurred_at) ?? item.occurred_at)}</time><span>${escapeHtml(timelineDetail(item) || "操作")}</span></li>`).join("");
  document.querySelector("#detail").innerHTML = `
    <div class="detail-head"><div><p class="eyebrow">${escapeHtml(view.workspace.slug)}</p><h3>${escapeHtml(view.workspace.name)}</h3></div><span class="badge">${escapeHtml(view.view)}</span></div>
    <div class="metric-grid"><div><span class="muted">当前计划</span><strong>${valueOrDash(planLabel(view.applied))}</strong></div><div><span class="muted">配额状态</span><strong>${escapeHtml(capacityLabel(view.statuses?.capacity))}</strong></div><div><span class="muted">工作区 ID</span><strong class="mono">${valueOrDash(workspaceRecordId(view))}</strong></div></div>
    <h4>资源使用</h4><div class="resource-list">${resources || `<div class="empty-state">暂无资源观测。</div>`}</div>
    <h4>配额运营动作</h4><div id="quota-action-list" class="quota-action-list">${renderQuotaActionButtons(view)}</div><div id="quota-action-form"></div>
    <div lang="${copy.lang}"><h4>${copy.title}</h4>${renderProductEntitlement(product, copy)}</div>
    <h4>最近操作</h4><ul class="timeline">${events || `<li class="muted">暂无时间线。</li>`}</ul>`;
  document.querySelectorAll("#quota-action-list .quota-action-choice").forEach((button) => {
    button.addEventListener("click", () => renderQuotaActionForm(view, quotaContext, button.dataset.actionKind));
  });
  document.querySelector("#product-assign")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void assignProduct(view.workspace.slug, fields, copy);
  });
  document.querySelector("#product-gift")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void grantGift(view.workspace.slug, fields, copy);
  });
  document.querySelector("#product-repair")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void repairDelivery(view.workspace.slug, copy);
  });
  document.querySelectorAll("#detail .gift-revoke").forEach((button) => {
    button.addEventListener("click", () => void revokeGift(view.workspace.slug, button.dataset.grantId, copy));
  });
  void loadRepairPreview(view.workspace.slug, copy);
  void loadExceptions();
}

let productAssignAttempt = null;

async function assignProduct(slug, fields, copy) {
  const status = document.querySelector("#product-assign-status");
  const body = {
    workspaceSlug: slug,
    billingAccountKey: String(fields.get("billingAccountKey") || ""),
    productPlanRevisionId: String(fields.get("productPlanRevisionId") || ""),
    reason: String(fields.get("reason") || ""),
  };
  const fingerprint = JSON.stringify(body);
  if (!productAssignAttempt || productAssignAttempt.fingerprint !== fingerprint) {
    productAssignAttempt = { fingerprint, idempotencyKey: `assign-${slug}-${Date.now()}` };
  }
  status.textContent = copy.assigning;
  try {
    await api("/ops/product-entitlements/assignments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, idempotencyKey: productAssignAttempt.idempotencyKey }),
    });
    status.textContent = copy.assigned;
    await loadWorkspace(slug);
    productAssignAttempt = null;
  } catch (error) {
    status.textContent = entitlementError(error, copy, copy.assignError);
    status.className = "status error";
  }
}

async function loadWorkspace(slug) {
  const detail = document.querySelector("#detail");
  detail.innerHTML = `<div class="loading">正在加载 ${escapeHtml(slug)}……</div>`;
  try {
    const [view, timeline, product, quotaContext] = await Promise.all([
      api(`/ops/quota/workspaces/${encodeURIComponent(slug)}`),
      api(`/ops/quota/workspaces/${encodeURIComponent(slug)}/timeline?limit=20`),
      api(`/ops/product-entitlements/workspaces/${encodeURIComponent(slug)}`),
      api("/ops/quota/context"),
    ]);
    renderDetail(view, timeline, product, quotaContext);
  } catch (error) {
    detail.innerHTML = `<div class="empty-state error">${escapeHtml(error instanceof Error ? error.message : "加载失败")}</div>`;
  }
}

function commaValues(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function renderSources() {
  const container = document.querySelector("#source-list");
  if (!contentState.sources.length) {
    container.innerHTML = `<div class="empty-state compact">还没有登记来源。</div>`;
    return;
  }
  container.innerHTML = contentState.sources.map((source) => {
    const license = source.license;
    return `<article class="source-card">
      <div class="source-card-head"><div><strong>${escapeHtml(source.label)}</strong><span class="mono">${escapeHtml(source.sourceKey)}</span></div><span class="badge ${source.status === "active" ? "success" : "muted-badge"}">${escapeHtml(source.status)}</span></div>
      <div class="source-meta"><span>${escapeHtml(source.jurisdiction || "未指定辖区")}</span><span>${escapeHtml(source.baseUrl || "无基础 URL")}</span><span>来源动作：${escapeHtml((source.allowedActions || []).join(", ") || "—")}</span></div>
      <div class="license-line"><span>许可 ${license ? `v${escapeHtml(license.revision)} · ${escapeHtml(license.licenseKind)}` : "尚无修订"}</span><span>${escapeHtml(license?.effectiveFrom || "")}</span></div>
    </article>`;
  }).join("");
}

function renderBatches() {
  const container = document.querySelector("#batch-list");
  if (!contentState.batches.length) {
    container.innerHTML = `<div class="empty-state compact">没有匹配的批次。</div>`;
  } else {
    container.innerHTML = contentState.batches.map((batch) => `<button class="batch-row" data-batch-id="${escapeHtml(batch.batchId)}">
      <span class="batch-main"><strong>${escapeHtml(batch.batchId)}</strong><span class="muted">${escapeHtml(batch.actorSubject)} · ${escapeHtml(batch.receivedAt)}</span></span>
      <span class="batch-counts">${batch.entryCount} 项 · <em class="status-${escapeHtml(batch.status)}">${escapeHtml(batch.status)}</em><small>拒绝 ${batch.rejectedCount} · 已发布 ${batch.publishedCount}</small></span>
    </button>`).join("");
    container.querySelectorAll(".batch-row").forEach((row) => row.addEventListener("click", () => void loadBatchDetail(row.dataset.batchId)));
  }
  document.querySelector("#batch-next").hidden = !contentState.batchesCursor;
}

function renderBatchDetail(detail) {
  const batch = detail?.batch;
  const summary = detail?.summary;
  const container = document.querySelector("#batch-detail");
  if (!batch || !summary) {
    container.className = "batch-detail empty-state";
    container.textContent = "批次详情会显示校验结果、来源许可快照和失败原因。";
    return;
  }
  const payloadByKey = new Map((batch.request?.items || []).map((item) => [item.entryKey, item]));
  const entries = (batch.entries || []).map((entry) => {
    const requestEntry = payloadByKey.get(entry.entryKey);
    const title = requestEntry?.operation === "upsert" ? requestEntry.payload?.document?.title : `${requestEntry?.operation || "操作"} · ${requestEntry?.payload?.target?.itemId || ""}`;
    const sourceKey = requestEntry?.operation === "upsert" ? requestEntry.payload?.source?.sourceKey : "";
    const issues = (entry.issues || []).map((item) => `<li class="${item.retryable ? "warning" : "error"}">${escapeHtml(item.code)}：${escapeHtml(item.message)}</li>`).join("");
    return `<li class="entry-card"><div class="entry-head"><strong>${escapeHtml(entry.entryKey)}</strong><span class="status-${escapeHtml(entry.status)}">${escapeHtml(entry.status)}</span></div><div>${escapeHtml(title || "无标题")}</div><span class="muted">${escapeHtml(sourceKey)}</span>${issues ? `<ul class="entry-issues">${issues}</ul>` : ""}</li>`;
  }).join("");
  const licenses = Object.entries(batch.sourceLicenseSnapshot || {}).map(([key, license]) => `<li><span>${escapeHtml(key)}</span><span>v${escapeHtml(license.revision)} · ${escapeHtml(license.licenseKind)}</span></li>`).join("");
  container.className = "batch-detail";
  document.querySelector("#batch-detail-status").textContent = `${summary.entryCount} 项 · ${summary.status}`;
  container.innerHTML = `<div class="detail-grid"><div><span class="muted">提交 actor</span><strong>${escapeHtml(summary.actorSubject)}</strong></div><div><span class="muted">校验修订</span><strong>v${escapeHtml(summary.validationRevision)}</strong></div><div><span class="muted">请求摘要</span><strong class="mono">${escapeHtml(summary.requestDigest)}</strong></div></div>
    <h4>条目与失败原因</h4><ul class="entry-list">${entries || `<li class="muted">无条目</li>`}</ul>
    <h4>校验时许可快照</h4><ul class="license-snapshot">${licenses || `<li class="muted">该批次提交时来源尚无许可修订记录。</li>`}</ul>`;
}

function renderAudit() {
  const container = document.querySelector("#audit-list");
  if (!contentState.audit.length) {
    container.innerHTML = `<li class="empty-state compact">没有匹配的审计事件。</li>`;
  } else {
    container.innerHTML = contentState.audit.map((event) => `<li><div><strong>${escapeHtml(event.kind)}</strong><span class="muted">${escapeHtml(event.actorSubject)}</span></div><time>${escapeHtml(event.occurredAt)}</time><span>${escapeHtml(event.batchId || "来源/系统操作")}</span><code>${escapeHtml(JSON.stringify(event.details || {}))}</code></li>`).join("");
  }
  document.querySelector("#audit-next").hidden = !contentState.auditCursor;
}

async function loadContent() {
  const status = document.querySelector("#batch-status");
  status.textContent = "正在加载内容维护数据……";
  status.className = "status muted";
  try {
    const [contract, sources] = await Promise.all([
      api("/content/contract"),
      api("/content/sources"),
    ]);
    contentState.sources = sources || [];
    renderSources();
    await Promise.all([loadBatches(), loadAudit()]);
    status.textContent = `契约 v${contract.contractVersion} · ${contentState.sources.length} 个来源`;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "内容维护数据加载失败";
    status.className = "status error";
    renderSources();
    renderBatches();
    renderAudit();
  }
}

async function registerSource(formData) {
  const status = document.querySelector("#source-status");
  status.textContent = "正在保存……";
  status.className = "status muted";
  const effectiveFrom = formData.get("effectiveFrom") || new Date().toISOString();
  try {
    const source = await api("/content/sources", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceKey: formData.get("sourceKey"),
        label: formData.get("label"),
        jurisdiction: formData.get("jurisdiction") || null,
        baseUrl: formData.get("baseUrl"),
        status: formData.get("status"),
        allowedActions: commaValues(formData.get("allowedActions")),
        license: {
          licenseKind: formData.get("licenseKind"),
          allowedActions: commaValues(formData.get("licenseAllowedActions")),
          effectiveFrom: new Date(effectiveFrom).toISOString(),
          evidenceUrl: formData.get("evidenceUrl") || null,
          evidenceText: formData.get("evidenceText") || null,
        },
      }),
    });
    contentState.sources = [source, ...contentState.sources.filter((item) => item.sourceKey !== source.sourceKey)].sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
    renderSources();
    status.textContent = `已保存 ${source.sourceKey} · 许可 v${source.license?.revision || "?"}`;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "来源保存失败";
    status.className = "status error";
  }
}

async function loadBatches(append = false) {
  const filter = document.querySelector("#batch-filter").value;
  const cursor = append ? contentState.batchesCursor : null;
  try {
    const result = await api(`/content/batches?limit=25${filter ? `&status=${encodeURIComponent(filter)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    contentState.batches = append ? [...contentState.batches, ...(result.items || [])] : (result.items || []);
    contentState.batchesCursor = result.nextCursor || null;
    renderBatches();
    document.querySelector("#batch-status").textContent = `已加载 ${contentState.batches.length} 个批次`;
  } catch (error) {
    document.querySelector("#batch-status").textContent = error instanceof Error ? error.message : "批次加载失败";
    document.querySelector("#batch-status").className = "status error";
  }
}

async function loadBatchDetail(batchId) {
  if (!batchId) return;
  document.querySelector("#batch-detail-status").textContent = "正在加载……";
  try {
    const detail = await api(`/content/batches/${encodeURIComponent(batchId)}/detail`);
    contentState.selectedBatch = detail;
    renderBatchDetail(detail);
  } catch (error) {
    document.querySelector("#batch-detail").className = "batch-detail empty-state error";
    document.querySelector("#batch-detail").textContent = error instanceof Error ? error.message : "批次详情加载失败";
  }
}

async function loadAudit(append = false) {
  const kind = document.querySelector("#audit-kind").value.trim();
  const batchId = document.querySelector("#audit-batch").value.trim();
  const cursor = append ? contentState.auditCursor : null;
  const params = new URLSearchParams({ limit: "25" });
  if (kind) params.set("kind", kind);
  if (batchId) params.set("batchId", batchId);
  if (cursor) params.set("cursor", cursor);
  try {
    const result = await api(`/content/audit?${params}`);
    contentState.audit = append ? [...contentState.audit, ...(result.items || [])] : (result.items || []);
    contentState.auditCursor = result.nextCursor || null;
    renderAudit();
    document.querySelector("#audit-status").textContent = `已加载 ${contentState.audit.length} 条审计事件`;
  } catch (error) {
    document.querySelector("#audit-status").textContent = error instanceof Error ? error.message : "审计加载失败";
    document.querySelector("#audit-status").className = "status error";
  }
}

async function init() {
  renderShell();
  userManager = setupUserManager();
  if (userManager) {
    user = await userManager.getUser();
    if (user?.expired) user = null;
  }
  renderAuth();
  if (user) {
    await search();
    if (activeView === "content") await loadContent();
    if (activeView === "legalbilling") await legalBilling.load();
  }
}

void init();
