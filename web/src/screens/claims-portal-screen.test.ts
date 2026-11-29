import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "svelte/compiler";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const screen = read("./ClaimsPortalScreen.svelte");
const turnstile = read("../components/PublicTurnstile.svelte");
const compact = (source: string) => source.replace(/\s+/g, " ");

function lockPredicate(): (status: unknown) => boolean {
  const match = screen.match(/function isSubmissionLocked\(status: [^)]*\): boolean \{([\s\S]*?)\n {2}\}/);
  expect(match).not.toBeNull();
  return new Function("status", match![1]!) as (status: unknown) => boolean;
}

describe("外部债权人门户填报解锁（JJI-014）", () => {
  test("submission.status 为 draft / null / undefined 时可编辑；submitted / closed 等非草稿状态锁定", () => {
    const locked = lockPredicate();
    expect([locked("draft"), locked(null), locked(undefined)]).toEqual([false, false, false]);
    expect([locked("submitted"), locked("closed"), locked("final")]).toEqual([true, true, true]);
    expect(screen).toContain("submitted = isSubmissionLocked(submission.status);");
    expect(screen).not.toContain('submitted = submission.status !== "draft"');
  });

  test("草稿字段与保存草稿只受 submitted 锁定；附件与提交另需真实持有 writeToken", () => {
    const source = compact(screen);
    for (const field of ["principal", "interestStart", "interestEnd"]) {
      expect(source).toContain(`bind:value={${field}} disabled={busy || submitted}`);
    }
    expect(source).toContain('disabled={busy || submitted} onclick={() => void saveDraft()}');
    expect(source).toContain("const writeBlocked = $derived(challengeRequired && !writeToken);");
    expect(source).toContain("disabled={busy || supplementBusy || writeBlocked || attachmentsLocked}");
    expect(source).toContain("disabled={busy || supplementBusy || writeBlocked || submitted} onclick={() => void submitClaim()}");
    expect(source.match(/"x-turnstile-token": writeToken/g)).toHaveLength(3);
  });

  test("open → form：会话成功后不再重置已卸载的 open widget，write widget 独立绑定 writeToken/resetWrite", () => {
    const source = compact(screen);
    expect(source).toContain('phase = "form"; await loadSubmission();');
    expect(source).toContain('finally { if (phase === "open") resetTurnstile(); busy = false; }');
    expect(source).toContain("bind:token={turnstileToken} bind:reset={resetTurnstile}");
    expect(source).toContain("bind:token={writeToken} bind:reset={resetWrite}");
    expect(source).toMatch(/\{#if writeBlocked\} <p class="hint">提交申报、回复补正或上传附件前，请完成安全验证。<\/p> \{:else\} <p class="ok">安全验证已通过/);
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
});
