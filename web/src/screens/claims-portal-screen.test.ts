import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLAIM_NATURE_LABELS, CLAIM_PROGRESS_EVENT_LABELS, isClaimNature } from "@surreal-ck/shared/claims-portal";
import { compile } from "svelte/compiler";
import { claimsPortalCaseZh } from "../lib/i18n/claims-portal-case.zh";
import { claimsPortalZh } from "../lib/i18n/claims-portal.zh";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const screen = read("./ClaimsPortalScreen.svelte");
const turnstile = read("../components/PublicTurnstile.svelte");
const compact = (source: string) => source.replace(/\s+/g, " ");

describe("外部债权人门户填报", () => {
  test("明细字段、汇总、草稿反馈和追加申报入口齐全", () => {
    for (const key of ["addItem", "claimNature", "totalPrincipal", "totalFixedInterest", "priorityClaim", "amend", "resubmit"]) {
      expect(screen).toContain(`portalCopy.${key}`);
    }
    expect(claimsPortalZh.draftSaved).toBe("草稿已保存 · ");
    expect(screen).toContain('let rateAnnual = $state<number>();');
    expect(screen).toContain('canAmendClaim(submission?.status, progress.stage)');
  });

  test("附件、补正和提交需要单独安全验证，草稿可直接保存", () => {
    const source = compact(screen);
    expect(source).toContain('<fieldset class="claim-fields" disabled={formLocked}>');
    expect(source).toContain('disabled={formLocked || submissionUnconfirmed} onclick={() => void saveDraft()}');
    expect(source).toContain("const writeBlocked = $derived(sessionExpired || (challengeRequired && !writeToken));");
    expect(source).toContain("disabled={busy || supplementBusy || writeBlocked || attachmentsLocked || (reply && replyAttachments.length >= 20)}");
    expect(source).toContain("disabled={formLocked || submissionUnconfirmed || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)} onclick={() => void submitClaim()}");
    expect(source.match(/"x-turnstile-token": writeToken/g)).toHaveLength(3);
    expect(source).toContain("if (!hasWriteReceipt(body?.submission, true)) { markSubmissionUnconfirmed(); return; }");
    expect(source).toContain("if (!hasWriteReceipt(body?.submission, false)) { markSubmissionUnconfirmed(); return; }");
  });

  test("纯利息或违约金明细可留空本金，日期格式用实例说明", () => {
    expect(screen).toContain("portalCopy.principalLabel(money.unit)");
    expect(claimsPortalZh.principalLabel("元")).toContain("纯利息或违约金项可填 0 或留空");
    expect(screen).toMatch(/bind:value=\{item\.principal\}\s*\/>/);
    expect(screen).not.toContain("YYYY-MM-DD");
  });

  test("提交成功后展示与 PDF 相同的申报回执编号", () => {
    expect(screen).toContain("claimReceiptNo(submission?.id)");
    expect(screen).toContain("{portalCopy.receiptNumber} <code>{receiptNo}</code>");
    expect(screen).toContain('fetchPortal("/submission.pdf"');
    expect(screen).not.toContain("claim-record.pdf");
  });

  test("提交和追加编辑共用保存草稿入口，进度展示首次提交与最近更新时间", () => {
    const source = compact(screen);
    expect(source).toContain('onclick={cancelEdit}>{portalCopy.cancelAmend}</button>');
    expect(source).toContain('onclick={() => void saveDraft()}>{portalCopy.saveDraft}</button>');
    expect(claimsPortalZh.savedInTab).toContain("草稿已保存到当前标签页");
    const progress = source.match(/aria-label="\{portalCopy\.progress\}".*?<\/section>/)?.[0];
    expect(progress).toContain('{portalCopy.firstSubmitted}</dt><dd><time datetime={submission.submittedAt}');
    expect(progress).toContain('{portalCopy.lastUpdated}</dt><dd><time datetime={submission.updatedAt}');
    expect(progress).toContain('{labels.event[event.stage]} · {labels.roles[claimProgressActorKey(event.actor)]} · <time datetime={event.createdAt}>');
    expect(CLAIM_PROGRESS_EVENT_LABELS.creditor_reply).toBe("补正回复");
  });

  test("申报附件与补正附件使用相同的格式和中文分类", () => {
    expect(screen).toContain(".pdf,.png,.jpg,.jpeg,.docx,.xlsx,.xls,.csv,.txt,text/plain");
    expect(claimsPortalZh.attachmentFormats).toContain("单文件最大 20MB");
    expect(screen).toContain("accept={attachmentAccept}");
    expect(screen).toContain("{@render attachmentPicker(attachmentType)}");
    expect(screen).toContain("{@render attachmentPicker(replyAttachmentType, true)}");
    expect(screen).toContain("portalCopy.uploadHint");
    expect(screen).toContain('labels.attachment[item.attachmentType ?? "other"]');
    expect(screen).toContain('form.set("attachmentType", type)');
  });

  test("open → form：会话成功后不再重置已卸载的 open widget，write widget 独立绑定 writeToken/resetWrite", () => {
    const source = compact(screen);
    expect(source).toContain('rechecking = false; sessionRejected = false; phase = "form";');
    expect(source).toContain('if (phase === "open" && !sessionToken) resetTurnstile();');
    expect(source).toContain("bind:token={turnstileToken} bind:reset={resetTurnstile}");
    expect(source).toContain("bind:token={writeToken} bind:reset={resetWrite}");
    expect(source).toContain("{portalCopy.securityHint}");
  });

  test("根据案名设置标题、标示会话有效期并展示劣后债权选项", () => {
    expect(screen).toContain("announcement?.case_name || workspaceName");
    expect(screen).toContain("{portalCopy.documentTitle}</title>");
    expect(screen).toContain("{portalCopy.validUntil}");
    expect(screen).toContain("Object.entries(labels.nature)");
    expect(CLAIM_NATURE_LABELS.subordinated).toBe("劣后债权");
    expect(isClaimNature("subordinated")).toBe(true);
  });

  test("PublicTurnstile 失败时展示中文错误与重试按钮，卸载时清空 token 与 reset", () => {
    const source = compact(turnstile);
    expect(source).toContain('<p role="alert">{failure === "verificationFailed" ? copy?.error ?? turnstileCopy[failure] : turnstileCopy[failure]}</p>');
    expect(source).toContain('<p role="status" aria-live="polite" aria-atomic="true">');
    expect(source).toContain('type="button" class="secondary" aria-disabled={waiting} onclick={() => void retry()}');
    expect(source).toContain('if (waiting) return;');
    expect(source).toContain('if (sitekey) { handle?.retry(); return; }');
    expect(source).toContain('failureCount >= 2');
    expect(screen.match(/onRetryUnavailable=\{refreshStatus\}/g)).toHaveLength(2);
    expect(claimsPortalZh.turnstileRetry).toBe("重试");
    expect(source).toContain('widget.remove(); if (handle === widget) handle = undefined; reset = () => {}; token = "";');
  });

  test("安全验证整页刷新只用原有申报草稿，保存失败需明确确认，忙碌时不刷新", () => {
    expect(turnstile).toContain('failureCount >= 2 && onRefreshPage && phase !== "verified"');
    expect(turnstile).toContain('aria-disabled={refreshBlocked || refreshing}');
    expect(screen).toContain('if (refreshBusy) return;');
    expect(screen).toContain('JSON.stringify(loadClaimsPortalDraft(ns)) === JSON.stringify(payload)');
    expect(screen).toContain('window.confirm(refreshCopy.refreshDraftFailed) && !refreshBusy');
    expect(screen).toContain('requestRefresh();');
    expect(screen.match(/onRefreshPage=\{refreshVerificationPage\}/g)).toHaveLength(2);
    expect(screen.match(/refreshBlocked=\{refreshBusy\}/g)).toHaveLength(2);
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

    expect(claimsPortalCaseZh.unregisteredPayout).toContain("未登记收款账户的，后续分配款将依法提存");
    expect(casePanel).toContain('title="{portalCaseCopy.accountHint}"');
    expect(casePanel).toContain("details:not([open]) > .content { display: none; }");
    expect(bankruptcyPanel).toContain(".case:not([open]) > .content { display: none; }");
    expect(screen).toContain('placeholder="{portalCopy.identityPlaceholder}"');
    expect(importDialog).toContain("onupdated?.()");
    expect(workbench).toContain('<ClaimsImportDialog layout="page" onopen={(id) => onopenworkbook?.(id)} onupdated={() => reloadTick++}');
    expect(reconcileDialog).toContain("formatClaimPrioritySummary(item)");
  });

  test("未核验首屏只允许本地填写，链接有效性核对后才可核验，失效时隐藏表单，重新核验保留同户已录入内容", () => {
    const source = compact(screen);
    expect(source).toContain('fetch(portalUrl("/status")');
    expect(source).toContain('activeStatus?.caseName || caseRecordName');
    expect(source).toContain("earlyEntry = untrack(() => !claimsPortalTabSession(slug, token).read());");
    expect(source).toContain("disabled={checkingStatus || busy || (challengeRequired && !turnstileToken)");
    expect(source).toContain("if (busy || checkingStatus || inactiveStatus || (challengeRequired && !turnstileToken)) return;");
    expect(source).toContain("{#if checkingStatus} <p class=\"hint\" role=\"status\">{portalCopy.checkingLink}</p> {:else}");
    expect(source).toMatch(/\{#if inactiveStatus\}[^]*?\{:else if \(checkingStatus && !earlyEntry\) \|\| \(sessionToken && busy\)\}[^]*?\{:else if restoreFailed\}[^]*?\{:else\} <section class="card" aria-label="\{portalCopy\.verify\}">/u);
    expect(source).toContain('placeholder="{portalCopy.namePlaceholder}"');
    expect(source).toContain('setInterval(() => { now = Date.now(); }, 15_000)');
    expect(source).toContain("{portalCopy.sessionReverify}");
    expect(source).toContain("{portalCopy.preservedDraft}");
    expect(source).toContain('!rechecking || draftId !== submission?.id');
  });

  test("逐笔计息参与草稿与追加修改回显，第 56 条勾选后方可正式提交", () => {
    const source = compact(screen);
    expect(source).toContain("{portalCopy.itemInterestOptions}");
    for (const field of ["interest_start", "interest_end", "annual_rate", "rate_segments"]) {
      expect(source).toContain(`${field}: item?.${field}`);
      expect(source).toContain(`${field}: item.${field}`);
    }
    expect(source).toContain("{portalCopy.lateNotice}");
    expect(source).toContain('type="checkbox" required bind:checked={lateSupplementAcknowledged}');
    expect(source).toContain('JSON.stringify({ ...payload, lateSupplementAcknowledged })');
    expect(source).toContain("{portalCopy.lateFeeStatus}");
    const panel = read("../components/ClaimsPortalCasePanel.svelte");
    expect(panel).toContain("{portalCaseCopy.transferTrail}");
    expect(panel).toContain("{portalCaseCopy.lateFee}");
    expect(panel).toContain("objection.receiptNo ?? claimObjectionReceiptNo(objection.id)");
  });

  test("第 56 条未缴说明办理方式，第 59 条转让与身份必填提示", () => {
    const source = compact(screen);
    const panel = compact(read("../components/ClaimsPortalCasePanel.svelte"));
    const meeting = compact(read("../features/meeting/RosterMeetingScreen.svelte"));
    expect(source).toContain("portalCopy.lateFeePaymentMethod");
    expect(source).toContain("portalCopy.lateFeeContactManager");
    expect(source).not.toContain("lateFeePaymentMethod} {activeStatus?.supplementFeeStandard");
    expect(source).toContain('data-claim-identity="name"');
    expect(source).toContain('data-claim-identity="code"');
    expect(source.match(/class="required-mark"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(panel).toContain("portalCaseCopy.transferMarker");
    expect(meeting).toContain("class=\"required-mark\"");
  });

  test("防丢失保护复用 session-draft 和 data-refresh-busy，上传中断文案中英文齐全", async () => {
    const { claimsPortalEn } = await import("../lib/i18n/claims-portal.en");
    expect(claimsPortalZh.uploadInterrupted).toBe("文件没有传完，请重新上传");
    expect(claimsPortalEn.uploadInterrupted).toBe("The file did not finish uploading. Please upload it again.");
    expect(screen).toContain('data-refresh-busy={refreshBusy ? "true" : undefined}');
    expect(screen).toContain('window.addEventListener("beforeunload", onBeforeUnload)');
    expect(screen).toContain("saveClaimsPortalDraft");
    expect(screen).toContain("loadClaimsPortalDraft");
    expect(screen).toContain("clearClaimsPortalDraft");
    expect(screen).toContain("portalCopy.leavePortal");
    expect(screen).toContain("claimUploadKey(slug, token, type, file)");
  });
});
