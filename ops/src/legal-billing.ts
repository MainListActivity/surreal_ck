import type {
  HostedRetentionPreview, HostedRetentionWorkspace, OpsPage, OpsTarget,
  PaddleClaimOutcome, PaddleLiveReviewReason, PendingPaddleSubscription, PrivacyRequestView,
} from "@surreal-ck/shared/ops-legal-billing";
import { escapeHtml } from "./html";

type OpsApi = <T>(path: string, init?: RequestInit) => Promise<T>;
const privacyPath = "/ops/privacy-requests";
const hostedPath = "/ops/hosted-retention/workspaces";
const privacyKinds: Record<PrivacyRequestView["kind"], string> = {
  access: "访问", correction: "更正", deletion: "删除", export: "导出", appeal: "申诉",
};
const jurisdictions: Record<PrivacyRequestView["jurisdiction"], string> = {
  unknown: "未知", oregon: "俄勒冈", "eea-uk": "EEA / 英国", other: "其他",
};
const decisions: Record<NonNullable<PrivacyRequestView["decision"]>, string> = {
  fulfilled: "已满足", denied: "已拒绝", referred: "已转介",
};
const claimOutcomes: Record<PaddleClaimOutcome, string> = {
  claimed: "认领已登记。配额状态请在工作区详情查看。",
  blocked_by_assignment: "已绑定，现有分配优先。请核对工作区当前订阅。",
  review_required: "需核对 Paddle 订阅状态、计费期或商用套餐映射。",
};
const paddleReviewReasons: Record<PaddleLiveReviewReason, string> = {
  plan_mismatch: "套餐与目录不符",
  currency_mismatch: "币种与目录不符",
  amount_mismatch: "金额与目录不符",
  payment_mismatch: "首笔付款与订阅不一致",
  account_limit: "计费账户已达到 24 小时自动开通上限",
  product_mapping_missing: "价格缺少已发布的商用套餐映射",
  duplicate_active_subscription: "当前工作区已有另一份有效订阅，需人工处理；未发放额外权益",
};

function options(labels: Record<string, string>): string {
  return Object.entries(labels).map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
}

function targetMarkup(prefix: string, label: string): string {
  return `<form id="${prefix}-search" class="ops-target-search">
    <fieldset>
      <label>${label}搜索<input type="search" name="query" maxlength="256" autocomplete="off" placeholder="名称、标识或记录 ID" /></label>
      <button type="submit" class="ghost">查找</button>
    </fieldset>
  </form>
  <label class="ops-field">选择${label}<select id="${prefix}-choice"><option value="">请选择</option></select></label>
  <p class="status muted" id="${prefix}-status" role="status"></p>`;
}

const refInput = 'maxlength="160" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,159}" autocomplete="off" required';

export function legalBillingMarkup(): string {
  return `<main id="legalbilling-view" class="ops-legal-layout" hidden>
    <section class="panel ops-legal-panel" aria-labelledby="privacy-title">
      <div class="panel-heading"><h2 id="privacy-title">隐私请求</h2><button id="privacy-refresh" type="button" class="ghost">刷新</button></div>
      <p class="status muted" id="privacy-status" role="status">登录后加载隐私请求。</p>
      <div id="privacy-content" hidden>
        <div class="ops-legal-split">
          <form id="privacy-register">
            <fieldset class="source-form">
              <legend>登记请求</legend>
              <label>请求类型<select name="kind">${options(privacyKinds)}</select></label>
              <label>司法辖区<select name="jurisdiction">${options(jurisdictions)}</select></label>
              <label>接收时间（UTC）<input name="receivedAt" type="datetime-local" step="1" required /></label>
              <label id="privacy-original-field" hidden>原案 ID<input name="originalRequestId" maxlength="256" autocomplete="off" placeholder="privacy_request:…" /></label>
              <div class="form-actions wide"><button type="submit">登记</button></div>
            </fieldset>
          </form>
          <form id="privacy-respond" hidden>
            <fieldset class="source-form">
              <legend>标记已答复</legend>
              <p class="wide muted" id="privacy-respond-target"></p>
              <label>答复时间（UTC）<input name="respondedAt" type="datetime-local" step="1" required /></label>
              <label>答复决定<select name="decision" required><option value="">请选择</option>${options(decisions)}</select></label>
              <label class="wide">答复摘要引用<input name="responseSummaryRef" ${refInput} placeholder="受限记录编号" /></label>
              <div class="form-actions wide"><button type="submit">保存答复</button></div>
            </fieldset>
          </form>
        </div>
        <p class="status muted" id="privacy-action-status" role="status"></p>
        <label class="ops-check"><input id="privacy-include-responded" type="checkbox" />包括已答复</label>
        <div class="ops-table-scroll" id="privacy-queue"></div>
        <button id="privacy-more" type="button" class="ghost more-button" hidden>加载更多请求</button>
      </div>
    </section>

    <section class="panel ops-legal-panel" aria-labelledby="hosted-title">
      <div class="panel-heading"><h2 id="hosted-title">托管留存</h2><button id="hosted-refresh" type="button" class="ghost">刷新预览</button></div>
      <p class="status muted" id="hosted-preview-status" role="status">登录后加载留存预览。</p>
      <div class="ops-legal-split" id="hosted-content" hidden>
        <div>
          ${targetMarkup("hosted-workspace", "工作区")}
          <div id="hosted-selection" hidden>
            <p id="hosted-window" class="ops-window" role="status"></p>
            <form id="hosted-end">
              <fieldset>
                <div class="source-form" id="hosted-end-fields">
                  <label>实际结束时间（UTC）<input type="datetime-local" step="1" name="endedAt" required /></label>
                  <label>导出交接凭证引用<input name="exportHandoffRef" ${refInput} placeholder="受限记录编号" /></label>
                  <label class="ops-check wide"><input type="checkbox" name="confirmed" required />已核实托管服务结束且无续订，已通知客户并确认导出可用</label>
                  <button type="submit">保存结束登记</button>
                </div>
                <button id="hosted-clear" class="ghost" type="submit" value="clear" formnovalidate hidden>撤销结束登记</button>
              </fieldset>
            </form>
            <form id="hosted-hold">
              <fieldset class="ops-hold-controls">
                <label class="ops-check"><input name="hold" type="checkbox" />开启保全</label>
                <button type="submit" class="ghost">保存保全</button>
              </fieldset>
            </form>
          </div>
          <p class="status muted" id="hosted-action-status" role="status"></p>
        </div>
        <div>
          <h3>Dry-run 候选</h3>
          <p class="muted">显示后台扫描当前批次，最多 25 个工作区。</p>
          <div id="hosted-preview" class="ops-table-scroll"></div>
        </div>
      </div>
    </section>

    <section class="panel ops-legal-panel" aria-labelledby="paddle-title">
      <div class="panel-heading"><h2 id="paddle-title">Paddle 待认领与复核订阅</h2><button id="paddle-refresh" type="button" class="ghost">刷新</button></div>
      <p class="status muted" id="paddle-status" role="status">登录后加载待认领与复核订阅。</p>
      <div id="paddle-content" hidden>
        <div class="ops-table-scroll" id="paddle-queue"></div>
        <button id="paddle-more" type="button" class="ghost more-button" hidden>加载更多订阅</button>
        <div id="paddle-selection" hidden>
          <h3 id="paddle-claim-target"></h3>
          <div class="ops-legal-split">
            <div>${targetMarkup("paddle-workspace", "工作区")}</div>
            <div>${targetMarkup("paddle-account", "计费账户")}</div>
          </div>
          <form id="paddle-claim">
            <fieldset class="ops-hold-controls">
              <label class="ops-check"><input name="confirmed" type="checkbox" required />已核实 Paddle 客户、工作区管理员与计费账户</label>
              <button type="submit">确认认领</button>
            </fieldset>
          </form>
        </div>
        <p id="paddle-claim-status" class="status muted" role="status"></p>
      </div>
    </section>
  </main>`;
}

function element<T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string): T {
  const result = root.querySelector<T>(selector);
  if (!result) throw new Error(`运营页面缺少控件 ${selector}`);
  return result;
}

function field<T extends HTMLInputElement | HTMLSelectElement = HTMLInputElement>(form: HTMLFormElement, name: string): T {
  return element<T>(form, `[name="${name}"]`);
}

function status(node: HTMLElement, message: string, error = false): void {
  node.textContent = message;
  node.classList.toggle("error", error);
}

function formInstant(form: HTMLFormElement, name: string): string {
  const instant = new Date(`${field(form, name).value}Z`);
  if (!Number.isFinite(instant.getTime())) throw new Error("请填写有效的 UTC 时间");
  return instant.toISOString();
}

function utc(value: string): string {
  return `<time datetime="${escapeHtml(value)}">${escapeHtml(value.replace("T", " ").replace(/(?:\.000)?Z$/u, " UTC"))}</time>`;
}

function table(columns: string[], rows: string): string {
  return `<table class="ops-legal-table"><thead><tr>${columns.map((title) => `<th scope="col">${title}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
}

function post<T>(api: OpsApi, path: string, body: object): Promise<T> {
  return api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function submit(form: HTMLFormElement, feedback: HTMLElement, action: (submitter: HTMLElement | null) => Promise<string>): void {
  const controls = element<HTMLFieldSetElement>(form, "fieldset");
  let pending = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending || controls.disabled) return;
    pending = true;
    controls.disabled = true;
    status(feedback, "正在处理……");
    try {
      status(feedback, await action(event.submitter));
    } catch (error) {
      status(feedback, error instanceof Error ? error.message : "操作失败", true);
    } finally {
      pending = false;
      controls.disabled = false;
    }
  });
}

function pagedQueue<T>(root: HTMLElement, prefix: string, read: (offset: number) => Promise<OpsPage<T>>, render: (items: T[]) => void) {
  const content = element(root, `#${prefix}-content`);
  const feedback = element(root, `#${prefix}-status`);
  const more = element<HTMLButtonElement>(root, `#${prefix}-more`);
  let items: T[] = [];
  let nextOffset: number | null = null;
  let version = 0;
  const load = async (offset = 0) => {
    const request = ++version;
    more.disabled = true;
    status(feedback, "正在加载……");
    try {
      const result = await read(offset);
      if (request !== version) return;
      items = offset === 0 ? result.items : items.concat(result.items);
      nextOffset = result.nextOffset;
      render(items);
      content.hidden = false;
      more.hidden = nextOffset === null;
      status(feedback, items.length ? `已加载 ${items.length} 条` : "当前没有记录。");
    } catch (error) {
      if (request !== version) return;
      content.hidden = true;
      status(feedback, error instanceof Error ? error.message : "列表加载失败", true);
    } finally {
      if (request === version) more.disabled = false;
    }
  };
  more.addEventListener("click", () => { if (nextOffset !== null) void load(nextOffset); });
  return load;
}

function targetPicker<T extends OpsTarget>(root: HTMLElement, prefix: string, search: (query: string) => Promise<T[]>, changed: () => void) {
  const form = element<HTMLFormElement>(root, `#${prefix}-search`);
  const select = element<HTMLSelectElement>(root, `#${prefix}-choice`);
  const feedback = element(root, `#${prefix}-status`);
  let items = new Map<string, T>();
  submit(form, feedback, async () => {
    const previousId = select.value;
    const found = await search(field(form, "query").value.trim());
    items = new Map(found.map((item) => [item.id, item]));
    select.innerHTML = '<option value="">请选择</option>';
    for (const item of found) {
      const option = root.ownerDocument.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name} · ${item.key} · ${item.id}`;
      select.append(option);
    }
    select.value = items.has(previousId) ? previousId : "";
    changed();
    return found.length === 50 ? "显示前 50 项，可缩小搜索范围。" : `找到 ${found.length} 项`;
  });
  select.addEventListener("change", changed);
  return {
    selected: () => items.get(select.value),
    clear() {
      select.value = "";
      changed();
    },
    update(item: T) {
      if (items.has(item.id)) items.set(item.id, item);
      if (select.value === item.id) changed();
    },
  };
}

function setupPrivacy(root: HTMLElement, api: OpsApi) {
  const register = element<HTMLFormElement>(root, "#privacy-register");
  const respond = element<HTMLFormElement>(root, "#privacy-respond");
  const kind = field<HTMLSelectElement>(register, "kind");
  const original = field(register, "originalRequestId");
  const includeResponded = element<HTMLInputElement>(root, "#privacy-include-responded");
  const feedback = element(root, "#privacy-action-status");
  const queue = element(root, "#privacy-queue");
  let responseId: string | null = null;
  let caseKey = crypto.randomUUID();
  const updateOriginalField = () => {
    original.required = kind.value === "appeal";
    element(root, "#privacy-original-field").hidden = !original.required;
  };
  kind.addEventListener("change", updateOriginalField);

  const load = pagedQueue(root, "privacy", (offset) =>
    api<OpsPage<PrivacyRequestView>>(`${privacyPath}?offset=${offset}&includeResponded=${includeResponded.checked}`), (items) => {
    queue.innerHTML = items.length ? table(["案件", "类型 / 辖区", "截止时间", "答复", "操作"], items.map((item, index) => {
      const action = !item.respondedAt ? `<button type="button" class="ghost" data-respond="${index}">标记已答复</button>`
        : item.decision === "denied" && item.kind !== "appeal" ? `<button type="button" class="ghost" data-appeal="${index}">登记申诉</button>` : "";
      const response = item.respondedAt ? `${item.decision ? decisions[item.decision] : "已答复"}<br>${utc(item.respondedAt)}<br>${escapeHtml(item.responseSummaryRef)}` : "待答复";
      return `<tr${item.overdue ? ' class="ops-overdue"' : ""}>
        <td><code>${escapeHtml(item.id)}</code>${item.originalRequestId ? `<br>原案 <code>${escapeHtml(item.originalRequestId)}</code>` : ""}</td>
        <td>${privacyKinds[item.kind]} · ${jurisdictions[item.jurisdiction]}
        ${item.exitIntake ? `<br>自助受理：${escapeHtml(item.exitIntake.workspace ?? "账号")} · 申请主体 ${escapeHtml(item.exitIntake.subject)}
          <br>${item.exitIntake.withdrawnAt ? "已撤回 " + utc(item.exitIntake.withdrawnAt) : "仅受理，不执行删除"}
          · 冷静期 ${item.exitIntake.coolingDays ?? "待定"} · 附件保留，不可标为已履行` : ""}</td>
        <td>${utc(item.dueAt)}${item.overdue ? '<br><strong class="error">逾期</strong>' : ""}</td>
        <td>${response}</td><td>${action}</td></tr>`;
    }).join("")) : "";
    queue.querySelectorAll<HTMLButtonElement>("[data-respond]").forEach((button) => button.addEventListener("click", () => {
      const item = items[Number(button.dataset.respond)];
      if (!item) return;
      responseId = item.id;
      respond.reset();
      respond.hidden = false;
      element(root, "#privacy-respond-target").textContent = item.id;
      field(respond, "respondedAt").focus();
    }));
    queue.querySelectorAll<HTMLButtonElement>("[data-appeal]").forEach((button) => button.addEventListener("click", () => {
      const item = items[Number(button.dataset.appeal)];
      if (!item) return;
      kind.value = "appeal";
      field(register, "jurisdiction").value = item.jurisdiction;
      original.value = item.id;
      updateOriginalField();
      field(register, "receivedAt").focus();
    }));
  });
  includeResponded.addEventListener("change", () => void load());
  submit(register, feedback, async () => {
    const { item } = await post<{ item: PrivacyRequestView }>(api, privacyPath, {
      caseKey, kind: kind.value, jurisdiction: field(register, "jurisdiction").value,
      receivedAt: formInstant(register, "receivedAt"),
      ...(kind.value === "appeal" ? { originalRequestId: original.value.trim() } : {}),
    });
    caseKey = crypto.randomUUID();
    register.reset();
    updateOriginalField();
    await load();
    return `已登记 ${item.id}`;
  });
  submit(respond, feedback, async () => {
    const id = responseId;
    if (!id) throw new Error("请先选择待答复案件");
    await post(api, `${privacyPath}/respond`, {
      id, respondedAt: formInstant(respond, "respondedAt"), decision: field(respond, "decision").value,
      responseSummaryRef: field(respond, "responseSummaryRef").value.trim(),
    });
    if (responseId === id) respond.hidden = true;
    await load();
    return `已保存 ${id} 的答复`;
  });
  return load;
}

function setupHosted(root: HTMLElement, api: OpsApi) {
  const previewStatus = element(root, "#hosted-preview-status");
  const content = element(root, "#hosted-content");
  const selection = element(root, "#hosted-selection");
  const end = element<HTMLFormElement>(root, "#hosted-end");
  const hold = element<HTMLFormElement>(root, "#hosted-hold");
  const feedback = element(root, "#hosted-action-status");
  const picker = targetPicker(root, "hosted-workspace", async (query) => {
    const { items } = await api<{ items: HostedRetentionWorkspace[] }>(`${hostedPath}?q=${encodeURIComponent(query)}`);
    return items;
  }, () => {
    const item = picker.selected();
    selection.hidden = !item;
    if (!item) return;
    const window = item.deleteAfter ? `${utc(item.deleteAfter)} · ${item.daysUntilDelete === 0 ? "导出窗口已届满" : `剩余 ${item.daysUntilDelete} 天`}` : "尚未登记服务结束";
    element(root, "#hosted-window").innerHTML = `${window}${item.hold ? " · 保全中" : ""}${item.purgeStarted ? " · 拆除中" : ""}`;
    end.hidden = item.purgeStarted;
    hold.hidden = item.purgeStarted;
    element(root, "#hosted-end-fields").hidden = item.status !== "active";
    element(root, "#hosted-clear").hidden = !item.endedAt && !item.exportHandoffRef;
    field(end, "endedAt").value = item.endedAt?.slice(0, 19) ?? "";
    field(end, "exportHandoffRef").value = item.exportHandoffRef ?? "";
    field(end, "confirmed").checked = false;
    field(hold, "hold").checked = item.hold;
  });

  let previewVersion = 0;
  async function load() {
    const version = ++previewVersion;
    status(previewStatus, "正在读取 dry-run 候选……");
    try {
      const result = await api<HostedRetentionPreview>("/ops/hosted-retention/dry-run");
      if (version !== previewVersion) return;
      content.hidden = false;
      status(previewStatus, `${result.candidates.length} 个候选，${result.missingExportHandoff} 个缺少交接凭证`);
      element(root, "#hosted-preview").innerHTML = result.candidates.length ? table(["工作区", "窗口截止（UTC）", "距窗口届满"], result.candidates.map((item) =>
        `<tr><td>${escapeHtml(item.name)}<br><code>${escapeHtml(item.id)}</code>${item.purgeStarted ? "<br>拆除中" : ""}</td>
        <td>${utc(item.deleteAfter)}</td><td>${escapeHtml(item.daysUntilDelete)} 天</td></tr>`).join("")) : "";
    } catch (error) {
      if (version !== previewVersion) return;
      content.hidden = true;
      status(previewStatus, error instanceof Error ? error.message : "留存预览加载失败", true);
    }
  }
  async function save(change: object): Promise<void> {
    const selected = picker.selected();
    if (!selected || selected.purgeStarted) throw new Error("请选择尚未进入拆除的工作区");
    const { item } = await post<{ item: HostedRetentionWorkspace }>(api, hostedPath, {
      ...change, workspaceId: selected.id, expectedUpdatedAt: selected.updatedAt,
    });
    picker.update(item);
    await load();
  }
  submit(end, feedback, async (button) => {
    if (button?.getAttribute("value") === "clear") {
      await save({ action: "clear" });
      return "已撤销结束登记";
    }
    await save({ action: "register", endedAt: formInstant(end, "endedAt"),
      exportHandoffRef: field(end, "exportHandoffRef").value.trim(), confirmed: field(end, "confirmed").checked });
    return "已保存结束登记";
  });
  submit(hold, feedback, async () => {
    const enabled = field(hold, "hold").checked;
    const selected = picker.selected();
    if (!enabled && selected?.hold && selected.daysUntilDelete === 0
        && !root.ownerDocument.defaultView?.confirm("解除保全后，已届满的工作区可进入拆除。继续吗？")) {
      field(hold, "hold").checked = true;
      return "保全已保留";
    }
    await save({ action: "set_hold", hold: enabled });
    return enabled ? "已开启保全" : "已解除保全";
  });
  return load;
}

function setupPaddle(root: HTMLElement, api: OpsApi) {
  const form = element<HTMLFormElement>(root, "#paddle-claim");
  const feedback = element(root, "#paddle-claim-status");
  const selection = element(root, "#paddle-selection");
  const queue = element(root, "#paddle-queue");
  let subscription: PendingPaddleSubscription | undefined;
  const findTarget = (kind: "workspace" | "billing_account", query: string) =>
    api<{ items: OpsTarget[] }>(`/ops/paddle/claim-targets?kind=${kind}&q=${encodeURIComponent(query)}`).then((data) => data.items);
  const resetConfirmation = () => { field(form, "confirmed").checked = false; };
  const workspace = targetPicker(root, "paddle-workspace", (query) => findTarget("workspace", query), resetConfirmation);
  const account = targetPicker(root, "paddle-account", (query) => findTarget("billing_account", query), resetConfirmation);
  const load = pagedQueue(root, "paddle", (offset) => api<OpsPage<PendingPaddleSubscription>>(`/ops/paddle/pending-claims?offset=${offset}`), (items) => {
    queue.innerHTML = items.length ? table(["订阅 / 交易 ID", "客户 ID", "套餐", "席位", "状态", "操作"], items.map((item, index) => {
      const state = item.quotaState === "review_required"
        ? `待复核${item.reviewReason ? `（${paddleReviewReasons[item.reviewReason]}）` : ""}` : "待认领";
      return `<tr><td><code>${escapeHtml(item.subscriptionId)}</code></td><td><code>${escapeHtml(item.customerId ?? "—")}</code></td>
      <td>${escapeHtml(item.planCode ?? "待核对")}</td><td>${escapeHtml(item.seatQuantity ?? "—")}</td>
      <td>${escapeHtml(item.status)} · ${escapeHtml(state)}</td><td>${!item.purchaseKind && item.customerId && item.planCode && item.reviewReason !== "duplicate_active_subscription" ? `<button type="button" class="ghost" data-claim="${index}">认领</button>` : "资料待核对"}</td></tr>`;
    }).join("")) : "";
    if (subscription && !items.some((item) => item.subscriptionId === subscription?.subscriptionId)) {
      subscription = undefined;
      selection.hidden = true;
    }
    queue.querySelectorAll<HTMLButtonElement>("[data-claim]").forEach((button) => button.addEventListener("click", () => {
      const item = items[Number(button.dataset.claim)];
      if (!item) return;
      if (subscription?.subscriptionId !== item.subscriptionId) {
        workspace.clear();
        account.clear();
      }
      subscription = item;
      selection.hidden = false;
      resetConfirmation();
      status(feedback, "");
      element(root, "#paddle-claim-target").textContent = `${item.subscriptionId} · ${item.customerId}`;
      element<HTMLInputElement>(root, '#paddle-workspace-search [name="query"]').focus();
    }));
  });
  submit(form, feedback, async () => {
    const selected = subscription;
    const workspaceId = workspace.selected()?.id;
    const billingAccountId = account.selected()?.id;
    if (!selected?.customerId || !workspaceId || !billingAccountId) throw new Error("请选择订阅、工作区和计费账户");
    const { result } = await post<{ result: PaddleClaimOutcome }>(api, "/ops/paddle/claims", {
      subscriptionId: selected.subscriptionId, customerId: selected.customerId, workspaceId, billingAccountId,
      confirmed: field(form, "confirmed").checked,
    });
    if (subscription === selected) {
      selection.hidden = true;
      subscription = undefined;
    }
    await load();
    return claimOutcomes[result];
  });
  return load;
}

export function setupLegalBilling({ root, api, isSignedIn }: { root: HTMLElement; api: OpsApi; isSignedIn: () => boolean }) {
  const privacy = setupPrivacy(root, api);
  const hosted = setupHosted(root, api);
  const paddle = setupPaddle(root, api);
  const reloads = [["privacy", privacy], ["hosted", hosted], ["paddle", paddle]] as const;
  for (const [name, load] of reloads) {
    element(root, `#${name}-refresh`).addEventListener("click", () => { if (isSignedIn()) void load(); });
  }
  return { async load() { if (isSignedIn()) await Promise.all(reloads.map(([, load]) => load())); } };
}
