import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CLAIMS_PORTAL_DRAFT_KEY,
  claimsPortalDraftNamespace,
  claimsPortalFormSnapshot,
  clearClaimsPortalDraft,
  isUploadRestartError,
  loadClaimsPortalDraft,
  parseClaimsPortalDraft,
  saveClaimsPortalDraft,
  type ClaimsPortalDraftPayload,
} from "./claims-portal-draft";
import { requestRefresh } from "./runtime-update";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function sampleDraft(overrides: Partial<ClaimsPortalDraftPayload> = {}): ClaimsPortalDraftPayload {
  return {
    claimItems: [
      {
        title: "货款债权",
        nature: "ordinary",
        principal: 1000,
        fixed_interest: 50,
        penalty: null,
        priority_claim: null,
        note: "合同编号 A-01",
      },
    ],
    interestStart: "2025-01-01",
    interestEnd: "2025-06-01",
    statement: "未提交的草稿说明",
    rateAnnual: 0.05,
    rateSegmentsJson: "",
    lateSupplementAcknowledged: false,
    editing: false,
    supplementReply: "",
    requestId: "",
    submissionId: null,
    savedAt: "2026-12-20T12:00:00.000Z",
    ...overrides,
  };
}

describe("claims-portal-draft（复用 session-draft）", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    (globalThis as { window: unknown }).window = { sessionStorage: storage };
  });

  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document: unknown }).document = originalDocument;
  });

  test("保存与刷新恢复复用 session-draft，且键/值/pagePath 绝不含链接令牌或凭证", async () => {
    const secretToken = "synthetic-link-token-secret-xyz";
    const ns = await claimsPortalDraftNamespace("case-alpha", secretToken);
    expect(ns.startsWith("ckdraft.v1.")).toBe(true);
    expect(ns).not.toContain(secretToken);

    saveClaimsPortalDraft(ns, "case-alpha", sampleDraft());
    expect(storage.length).toBe(1);
    const storedKey = storage.key(0)!;
    const storedRaw = storage.getItem(storedKey)!;
    expect(storedKey).toBe(ns);
    expect(storedKey).not.toContain(secretToken);
    expect(storedRaw).not.toContain(secretToken);
    expect(storedRaw).not.toContain("turnstile");
    expect(storedRaw).not.toContain("identityCode");
    expect(storedRaw).not.toContain("sessionToken");
    expect(storedRaw).toContain(CLAIMS_PORTAL_DRAFT_KEY);

    const parsed = JSON.parse(storedRaw) as { entries: Array<{ pagePath: string }> };
    expect(parsed.entries[0]?.pagePath).toBe("/claims/case-alpha");

    const restored = loadClaimsPortalDraft(ns);
    expect(restored).toEqual(sampleDraft());
  });

  test("不同链接与不同案件命名空间互相隔离不串草稿", async () => {
    const nsA = await claimsPortalDraftNamespace("case-alpha", "link-token-a");
    const nsB = await claimsPortalDraftNamespace("case-alpha", "link-token-b");
    const nsOtherCase = await claimsPortalDraftNamespace("case-beta", "link-token-a");

    saveClaimsPortalDraft(nsA, "case-alpha", sampleDraft({ statement: "仅属于链接 A" }));
    expect(loadClaimsPortalDraft(nsA)?.statement).toBe("仅属于链接 A");
    expect(loadClaimsPortalDraft(nsB)).toBeNull();
    expect(loadClaimsPortalDraft(nsOtherCase)).toBeNull();

    clearClaimsPortalDraft(nsA);
    expect(loadClaimsPortalDraft(nsA)).toBeNull();
    expect(storage.length).toBe(0);
  });

  test("坏格式草稿被拒绝且快照能正确检测未保存变更", () => {
    expect(parseClaimsPortalDraft(null)).toBeNull();
    expect(parseClaimsPortalDraft({ claimItems: [] })).toBeNull();
    expect(parseClaimsPortalDraft({ ...sampleDraft(), editing: "yes" })).toBeNull();

    const base = claimsPortalFormSnapshot({
      claimItems: sampleDraft().claimItems,
      interestStart: "2025-01-01",
      interestEnd: "2025-06-01",
      statement: "原始",
      rateAnnual: 0.05,
      rateSegmentsJson: "",
      lateSupplementAcknowledged: false,
      supplementReply: "",
    });
    const dirty = claimsPortalFormSnapshot({
      claimItems: sampleDraft().claimItems,
      interestStart: "2025-01-01",
      interestEnd: "2025-06-01",
      statement: "已修改",
      rateAnnual: 0.05,
      rateSegmentsJson: "",
      lateSupplementAcknowledged: false,
      supplementReply: "",
    });
    expect(base).not.toBe(dirty);
  });

  test("服务重启类上传错误识别", () => {
    expect(isUploadRestartError({ status: 502 })).toBe(true);
    expect(isUploadRestartError({ status: 503 })).toBe(true);
    expect(isUploadRestartError({ status: 504 })).toBe(true);
    expect(isUploadRestartError({ status: 500, code: "hono-origin-unreachable" })).toBe(true);
    expect(isUploadRestartError({ status: 400, code: "bad-request" })).toBe(false);
    expect(isUploadRestartError({ status: 413 })).toBe(false);
    expect(isUploadRestartError(null)).toBe(false);
  });

  test("正在保存或上传时 data-refresh-busy=true 阻断更新提示栏直接刷新", () => {
    let alerted = "";
    let reloaded = false;
    let confirmed = false;
    (globalThis as { window: unknown }).window = {
      sessionStorage: storage,
      alert(message: string) {
        alerted = message;
      },
      confirm() {
        confirmed = true;
        return true;
      },
      location: {
        reload() {
          reloaded = true;
        },
      },
    };
    (globalThis as { document: unknown }).document = {
      documentElement: { lang: "zh-CN" },
      querySelector(selector: string) {
        return selector === '[data-refresh-busy="true"]' ? {} : null;
      },
    };

    requestRefresh();
    expect(alerted).toContain("正在导入或保存");
    expect(confirmed).toBe(false);
    expect(reloaded).toBe(false);
  });
});
