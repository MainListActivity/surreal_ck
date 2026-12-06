import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLAIM_NATURE_LABELS, CLAIM_PROGRESS_EVENT_LABELS, isClaimNature } from "@surreal-ck/shared/claims-portal";
import { compile } from "svelte/compiler";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const screen = read("./ClaimsPortalScreen.svelte");
const turnstile = read("../components/PublicTurnstile.svelte");
const compact = (source: string) => source.replace(/\s+/g, " ");

describe("外部债权人门户填报", () => {
  test("明细字段、汇总、草稿反馈和追加申报入口齐全", () => {
    for (const text of ["+ 添加一笔债权", "债权性质", "总申报本金", "固定利息合计", "担保或优先权主张", "追加/修改申报明细", "重新提交申报", "草稿已保存 ·"]) {
      expect(screen).toContain(text);
    }
    expect(screen).toContain('let rateAnnual = $state<number>();');
    expect(screen).toContain('canAmendClaim(submission?.status, progress.stage)');
  });

  test("附件、补正和提交需要单独安全验证，草稿可直接保存", () => {
    const source = compact(screen);
    expect(source).toContain('<fieldset class="claim-fields" disabled={formLocked}>');
    expect(source).toContain('disabled={formLocked} onclick={() => void saveDraft()}');
    expect(source).toContain("const writeBlocked = $derived(sessionExpired || (challengeRequired && !writeToken));");
    expect(source).toContain("disabled={busy || supplementBusy || writeBlocked || attachmentsLocked || (reply && replyAttachments.length >= 20)}");
    expect(source).toContain("disabled={formLocked || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)} onclick={() => void submitClaim()}");
    expect(source.match(/"x-turnstile-token": writeToken/g)).toHaveLength(3);
  });

  test("纯利息或违约金明细可留空本金，日期格式用实例说明", () => {
    expect(screen).toContain("纯利息或违约金项可填 0 或留空");
    expect(screen).toMatch(/bind:value=\{item\.principal\}\s*\/>/);
    expect(screen).not.toContain("YYYY-MM-DD");
  });

  test("提交成功后展示与 PDF 相同的申报回执编号", () => {
    expect(screen).toContain("claimReceiptNo(submission?.id)");
    expect(screen).toContain("申报回执编号 <code>{receiptNo}</code>");
    expect(screen).not.toContain("claim-record.pdf");
  });

  test("提交和追加编辑共用保存草稿入口，进度展示首次提交与最近更新时间", () => {
    const source = compact(screen);
    expect(source).toMatch(/<button [^>]*onclick=\{cancelEdit\}>取消修改<\/button> \{\/if\} <button [^>]*onclick=\{\(\) => void saveDraft\(\)\}>保存草稿<\/button>/);
    expect(source).toContain("草稿已保存到当前标签页");
    const progress = source.match(/aria-label="申报进度".*?<\/section>/)?.[0];
    expect(progress).toContain('首次提交时间</dt><dd><time datetime={submission.submittedAt}');
    expect(progress).toContain('最近更新时间</dt><dd><time datetime={submission.updatedAt}');
    expect(progress).toContain('{CLAIM_PROGRESS_EVENT_LABELS[event.stage]} · {event.actor} · <time datetime={event.createdAt}>');
    expect(CLAIM_PROGRESS_EVENT_LABELS.creditor_reply).toBe("补正回复");
  });

  test("申报附件与补正附件使用相同的格式和中文分类", () => {
    expect(screen).toContain(".pdf,.png,.jpg,.jpeg,.docx,.xlsx,.xls,.csv,.txt,text/plain");
    expect(screen).toContain("单文件最大 20MB");
    expect(screen).toContain("accept={attachmentAccept}");
    expect(screen).toContain("{@render attachmentPicker(attachmentType)}");
    expect(screen).toContain("{@render attachmentPicker(replyAttachmentType, true)}");
    expect(screen).toContain("选中文件后自动上传");
    expect(screen).toContain('CLAIM_ATTACHMENT_LABELS[item.attachmentType ?? "other"]');
    expect(screen).toContain('form.set("attachmentType", type)');
  });

  test("open → form：会话成功后不再重置已卸载的 open widget，write widget 独立绑定 writeToken/resetWrite", () => {
    const source = compact(screen);
    expect(source).toContain('rechecking = false; sessionRejected = false; phase = "form";');
    expect(source).toContain('if (phase === "open" && !sessionToken) resetTurnstile();');
    expect(source).toContain("bind:token={turnstileToken} bind:reset={resetTurnstile}");
    expect(source).toContain("bind:token={writeToken} bind:reset={resetWrite}");
    expect(source).toContain('请完成安全验证后提交申报、异议或收款账户。');
  });

  test("根据案名设置标题、标示会话有效期并展示劣后债权选项", () => {
    expect(screen).toContain("announcement?.case_name || workspaceName");
    expect(screen).toContain("债权申报 - 吉吉</title>");
    expect(screen).toContain("本次会话有效至");
    expect(screen).toContain("Object.entries(CLAIM_NATURE_LABELS)");
    expect(CLAIM_NATURE_LABELS.subordinated).toBe("劣后债权");
    expect(isClaimNature("subordinated")).toBe(true);
  });

  test("PublicTurnstile 失败时展示中文错误与重试按钮，卸载时清空 token 与 reset", () => {
    const source = compact(turnstile);
    expect(source).toContain('{#if error} <p role="alert">{error}</p> <button type="button" class="secondary" onclick={() => handle?.retry()}>重试</button>');
    expect(source).toContain('widget.remove(); if (handle === widget) handle = undefined; reset = () => {}; token = "";');
  });

  test("组件可被 Svelte 编译", () => {
    for (const [name, source] of [["ClaimsPortalScreen.svelte", screen], ["PublicTurnstile.svelte", turnstile]] as const) {
      expect(() => compile(source, { filename: name, generate: "client" })).not.toThrow();
    }
  });

  test("联行号 pattern 保留花括号量词且门户/案件面板修复折叠态与提示文案", () => {
    const casePanel = read("../components/ClaimsPortalCasePanel.svelte");
    const bankruptcyPanel = read("../components/BankruptcyCasePanel.svelte");
    const importDialog = read("../components/ClaimsImportDialog.svelte");
    const workbench = read("../features/case/CaseWorkbenchScreen.svelte");
    const reconcileDialog = read("../components/ClaimsReconcileDialog.svelte");

    for (const [name, source] of [
      ["ClaimsPortalCasePanel.svelte", casePanel],
      ["BankruptcyCasePanel.svelte", bankruptcyPanel],
    ] as const) {
      const compiled = compile(source, { filename: name, generate: "client" });
      expect(compiled.js.code).toContain("[0-9]{12}");
      expect(compiled.js.code).not.toContain("[0-9]12");
    }

    expect(casePanel).toContain("未登记收款账户的，后续分配款将依法提存");
    expect(casePanel).toContain('title="请输入 5 至 32 位数字银行账号"');
    expect(casePanel).toContain("details:not([open]) > .content { display: none; }");
    expect(bankruptcyPanel).toContain(".case:not([open]) > .content { display: none; }");
    expect(screen).toContain('placeholder="请输入统一社会信用代码或身份证号码"');
    expect(importDialog).toContain("onupdated?.()");
    expect(workbench).toContain('<ClaimsImportDialog layout="page" onopen={(id) => onopenworkbook?.(id)} onupdated={() => reloadTick++}');
    expect(reconcileDialog).toContain("formatClaimPrioritySummary(item)");
  });

  test("未核验首屏先读取链接状态，失效链接隐藏登录表单，重新核验保留同户已录入内容", () => {
    const source = compact(screen);
    expect(source).toContain('fetch(portalUrl("/status")');
    expect(source).toContain('activeStatus?.caseName || caseRecordName');
    expect(source).toMatch(/\{#if inactiveStatus\}[^]*?\{:else if checkingStatus \|\| \(sessionToken && busy\)\}[^]*?\{:else\} <section class="card" aria-label="核验身份">/u);
    expect(source).toContain('placeholder="请输入债权人全称或姓名"');
    expect(source).toContain('setInterval(() => { now = Date.now(); }, 15_000)');
    expect(source).toContain("当前核验会话已到期，请重新核验身份后继续");
    expect(source).toContain("已录入的未提交草稿仍保留在当前页面");
    expect(source).toContain('!rechecking || draftId !== submission?.id');
  });

  test("逐笔计息参与草稿与追加修改回显，第 56 条勾选后方可正式提交", () => {
    const source = compact(screen);
    expect(source).toContain("逐笔计息（选填）");
    for (const field of ["interest_start", "interest_end", "annual_rate", "rate_segments"]) {
      expect(source).toContain(`${field}: item?.${field}`);
      expect(source).toContain(`${field}: item.${field}`);
    }
    expect(source).toContain("《企业破产法》第 56 条逾期补充申报事前告知");
    expect(source).toContain('type="checkbox" required bind:checked={lateSupplementAcknowledged}');
    expect(source).toContain('JSON.stringify({ ...payload, lateSupplementAcknowledged })');
    expect(source).toContain('逾期补充申报（第 56 条） · 审查费状态：');
    const panel = read("../components/ClaimsPortalCasePanel.svelte");
    expect(panel).toContain("债权转让溯源记录");
    expect(panel).toContain("逾期审查费状态");
    expect(panel).toContain("objection.receiptNo ?? claimObjectionReceiptNo(objection.id)");
  });
});
