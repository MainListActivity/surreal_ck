import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";
import { readCaseLocationParams, resolveCaseWriteGate } from "../../lib/case-workbench-gate";

describe("CaseWorkbenchScreen slow write-status gate", () => {
  test("distinguishes checking/unverified/lapsed from non-admin locked state and parses URL synchronously", () => {
    const src = readFileSync(new URL("./CaseWorkbenchScreen.svelte", import.meta.url), "utf8");
    const out = compile(src, { filename: "CaseWorkbenchScreen.svelte", generate: "client" });
    expect(out.js.code.length).toBeGreaterThan(0);

    expect(src).toContain("getWorkspaceWriteStatus");
    expect(src).toContain("retryWorkspaceWriteStatus");
    expect(src).toContain("resolveCaseWriteGate");
    expect(src).toContain("readCaseLocationParams");
    expect(src).toContain("writeGate === \"checking\"");
    expect(src).toContain("writeGate === \"unverified\"");
    expect(src).toContain("writeGate === \"lapsed\"");
    expect(src).toContain("checking-write");
    expect(src).not.toContain("{#if canWrite}\n                <ClaimsTokenDialog");
    expect(src).not.toContain("{#if canWrite}\n              <ClaimsImportDialog");
  });

  test("all three write-gated panels use writeGate === 'ready' and writeBlocked snippet", () => {
    const src = readFileSync(new URL("./CaseWorkbenchScreen.svelte", import.meta.url), "utf8");
    const readyMatches = src.match(/\{#if writeGate === "ready"\}/g) ?? [];
    const blockedMatches = src.match(/\{@render writeBlocked\(/g) ?? [];
    expect(readyMatches.length).toBe(3);
    expect(blockedMatches.length).toBe(3);
  });

  test("resolveCaseWriteGate handles slow checking -> writable, unverified -> retry -> writable, lapsed, and non-admin", () => {
    // 管理员在慢接口下 writeStatus=checking，不得误判为非管理员。
    expect(resolveCaseWriteGate({ isAdmin: true, canWrite: false, writeStatus: "checking" })).toBe("checking");
    // 校验完成转为 writable / canWrite=true -> ready。
    expect(resolveCaseWriteGate({ isAdmin: true, canWrite: true, writeStatus: "writable" })).toBe("ready");
    // 校验失败 -> unverified（显示重试按钮），重试成功后 -> ready。
    expect(resolveCaseWriteGate({ isAdmin: true, canWrite: false, writeStatus: "unverified" })).toBe("unverified");
    expect(resolveCaseWriteGate({ isAdmin: true, canWrite: true, writeStatus: "writable" })).toBe("ready");
    // 订阅失效 -> lapsed（只读提示）。
    expect(resolveCaseWriteGate({ isAdmin: true, canWrite: false, writeStatus: "lapsed" })).toBe("lapsed");
    // 非管理员 -> 始终提示管理员权限。
    expect(resolveCaseWriteGate({ isAdmin: false, canWrite: false, writeStatus: "checking" })).toBe("admin_required");
    expect(resolveCaseWriteGate({ isAdmin: false, canWrite: false, writeStatus: "writable" })).toBe("admin_required");
  });

  test("readCaseLocationParams parses ?step=collect and ?view=tokens synchronously before onMount", () => {
    expect(readCaseLocationParams("?step=collect")).toEqual({ requestedStep: "collect", view: null });
    expect(readCaseLocationParams("?step=announce&view=tokens")).toEqual({ requestedStep: "announce", view: "tokens" });
    expect(readCaseLocationParams("?step=review&view=interest")).toEqual({ requestedStep: "review", view: "interest" });
    expect(readCaseLocationParams("?step=announce&view=unknown")).toEqual({ requestedStep: "announce", view: null });
    expect(readCaseLocationParams("")).toEqual({ requestedStep: null, view: null });
  });
});
