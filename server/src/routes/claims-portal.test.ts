import { memoryAttachmentQueries } from "../../test/claims-intent-memory";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import { env } from "../env";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { createPublicProtection } from "../public-entry/protection";
import { handleError } from "../middleware/error";
import { ClaimsPortalService, type ClaimsQueryable } from "../claims-portal/service";
import { MAX_ATTACHMENT_BYTES } from "../claims-portal/constants";
import { HttpError } from "../http-error";
import { createClaimsPortalRoutes } from "./claims-portal";
import { hashToken } from "../claims-portal/crypto";

const PEPPER = "test-claims-portal-pepper-32bytes-min!!";

const testUser = {
  subject: "user-123",
  email: "ada@example.test",
  raw: { db: "ws_case_a", ac: "admin" },
  rawToken: "test-token",
};

function useUser(user = testUser): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    c.set("user", { ...user });
    await next();
  };
}

type Store = {
  roster: { id: string; name: string; identity_code: string };
  tokens: Array<Record<string, unknown>>;
  submissions: Array<Record<string, unknown>>;
  attachments: Array<Record<string, unknown>>;
  supplements: Array<Record<string, unknown>>;
  caseRow?: Record<string, unknown>;
  announcement?: Record<string, unknown>;
  transfers?: Array<Record<string, unknown>>;
  seq: number;
};

function createMemoryDb(store: Store): ClaimsQueryable {
  const intentQuery = memoryAttachmentQueries(store);
  return {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      const attachmentResult = intentQuery(sql, vars);
      if (attachmentResult) return attachmentResult;
      const idStr = vars.id != null ? String(vars.id) : "";
      const rosterStr = vars.roster != null ? String(vars.roster) : "";
      const submissionStr = vars.submission != null ? String(vars.submission) : "";

      if (sql.includes("FROM $id") && sql.includes("name, identity_code")) {
        if (idStr === store.roster.id) return [[store.roster]];
        return [[]];
      }
      if (sql.includes("SELECT id, roster_id, token_hash, status FROM $id")) {
        const token = store.tokens.find((row) => String(row.id) === idStr);
        return [[token].filter(Boolean)];
      }
      if (sql.includes("FROM creditor_roster WHERE id INSIDE")) {
        return [[store.roster].filter((row) => (vars.rosterIds as unknown[]).map(String).includes(row.id))];
      }
      if (sql.includes("CREATE $entry.token")) {
        for (const entry of vars.entries as { roster: unknown; token: unknown; hash: string }[]) {
          for (const old of store.tokens) {
            if (old.roster_id === String(entry.roster) && old.status === "active") old.status = "revoked";
          }
          store.tokens.push({
            id: String(entry.token), roster_id: String(entry.roster), token_hash: entry.hash,
            status: "active", opened_at: null, last_attempt_at: null, failure_count: 0, locked_until: null,
            created_by: vars.createdBy, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          });
        }
        return [[]];
      }
      if (sql.includes("FROM claim_access_token ORDER BY")) return [[...store.tokens]];
      if (sql.includes("FROM claim_access_token WHERE token_hash")) {
        const row = store.tokens.find((token) => token.token_hash === vars.tokenHash);
        return [[row].filter(Boolean)];
      }
      if (sql.includes("FROM ONLY bankruptcy_case:current")) {
        if (sql !== "SELECT * FROM ONLY bankruptcy_case:current;") throw new Error("主档须兼容未应用 085 的案件");
        return [store.caseRow];
      }
      if (sql.includes("FROM ONLY creditor_announcement")) return [store.announcement];
      if (sql.includes("FROM claim_transfer_record WHERE roster_id")) {
        const transfers = store.transfers?.filter((entry) => entry.roster_id === rosterStr) ?? [];
        return [sql.includes("SELECT VALUE id") ? transfers.slice(0, 1).map(({ id }) => id) : transfers];
      }
      if (sql.startsWith("UPDATE $id SET") && sql.includes("failure_count")) {
        const token = store.tokens.find((row) => String(row.id) === idStr);
        if (token) {
          token.last_attempt_at = vars.now;
          if (sql.includes("opened_at")) {
            token.opened_at = token.opened_at ?? vars.now;
            token.failure_count = 0;
            token.locked_until = null;
          } else {
            token.failure_count = vars.failureCount;
            token.locked_until = vars.lockedUntil;
          }
        }
        return [[token].filter(Boolean)];
      }
      if (sql.includes("FROM claim_submission WHERE roster_id") || sql.includes("SELECT * FROM claim_submission WHERE roster_id")) {
        const row = store.submissions.find((item) => String(item.roster_id) === rosterStr);
        return [[row].filter(Boolean)];
      }
      if (sql.includes("CREATE claim_submission CONTENT")) {
        store.seq += 1;
        const row = {
          id: `claim_submission:s${store.seq}`,
          roster_id: rosterStr,
          identity_code: vars.identityCode,
          principal: null,
          status: "draft",
          submitted_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        store.submissions.push(row);
        return [[row]];
      }
      if (sql.includes("SELECT * FROM claim_submission ORDER BY")) return [[...store.submissions]];
      if (sql.startsWith("UPDATE $id SET") && sql.includes("WHERE status = $status")) {
        const row = store.submissions.find((item) => String(item.id) === idStr);
        if (!row || row.status !== vars.status || row.portal_stage === "final" || row.updated_at !== vars.updatedAt) return [[]];
        if (sql.includes("claim_items =")) {
          Object.assign(row, {
            claim_items: vars.claimItems,
            principal: vars.principal,
            fixed_interest: vars.fixedInterest,
            penalty: vars.penalty,
          });
        }
        if (sql.includes("rate_segments =")) {
          Object.assign(row, {
            rate_segments: vars.rateSegments,
            interest_start: vars.interestStart,
            interest_end: vars.interestEnd,
            interest_method: vars.interestMethod,
            statement: vars.statement,
          });
        }
        if (sql.includes('status = "submitted"')) {
          row.status = "submitted";
          row.portal_stage = "submitted";
          row.submitted_at = row.submitted_at ?? new Date().toISOString();
        }
        row.updated_at = new Date().toISOString();
        return [[row]];
      }

      if (sql.includes("FROM claim_attachment WHERE submission_id")) {
        return [store.attachments.filter((item) => String(item.submission_id) === submissionStr)];
      }
      if (sql.includes("CREATE claim_attachment CONTENT")) {
        store.seq += 1;
        const row = {
          id: `claim_attachment:a${store.seq}`,
          submission_id: submissionStr,
          attachment_type: vars.attachmentType,
          file_name: vars.fileName,
          content_type: vars.contentType,
          byte_size: vars.byteSize,
          storage_key: vars.storageKey,
          uploaded_at: vars.uploadedAt,
          created_at: new Date().toISOString(),
        };
        store.attachments.push(row);
        return [[row]];
      }
      if (sql.includes("FROM $id") && sql.includes("storage_key")) {
        const row = store.attachments.find((item) => String(item.id) === idStr);
        return [[row].filter(Boolean)];
      }
      if (sql.includes("FROM claim_progress_event") || sql.includes("FROM claim_decision")) return [[]];
      if (sql.includes("FROM claim_objection") || sql.includes("FROM creditor_payout_account")) return [[]];
      if (sql.includes("FROM claim_supplement WHERE submission_id")) {
        const rows = store.supplements
          .filter((item) => String(item.submission_id) === submissionStr)
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        return [rows];
      }
      if (sql.includes("FROM $roster")) {
        const row = String(vars.roster) === rosterStr ? store.roster : null;
        return [[row].filter(Boolean)];
      }
      if (sql.includes("INSERT INTO claim_supplement")) {
        store.seq += 1;
        const row = {
          id: `claim_supplement:sp${store.seq}`,
          submission_id: submissionStr,
          direction: "creditor_reply",
          body: vars.body,
          actor: vars.actor,
          created_at: new Date().toISOString(),
        };
        store.supplements.push(row);
        return [[row]];
      }
      throw new Error(`unhandled sql: ${sql.slice(0, 100)}`);
    },
  };
}

function makeMemoryStorage(putObjectError?: HttpError) {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    objects,
    storage: {
      async putObject(input: { key: string; bytes: Uint8Array; contentType: string }) {
        if (putObjectError) throw putObjectError;
        objects.set(input.key, { bytes: input.bytes, contentType: input.contentType });
      },
      async getObject(key: string) {
        const hit = objects.get(key);
        if (!hit) {
          throw new HttpError(404, "attachment-object-missing", "missing");
        }
        return {
          body: hit.bytes,
          contentType: hit.contentType,
          contentLength: hit.bytes.byteLength,
        };
      },
    },
  };
}

function makeApp(options?: {
  currentAdmin?: () => boolean;
  pepper?: string | null;
  attachmentConfigured?: boolean;
  checkDiskSpace?: () => Promise<number>;
  putObjectError?: HttpError;
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  user?: typeof testUser;
  now?: () => number;
  protection?: ReturnType<typeof createPublicProtection>;
}) {
  const store: Store = {
    roster: { id: "creditor_roster:r1", name: "张三", identity_code: "ID-001" },
    tokens: [],
    submissions: [],
    attachments: [],
    supplements: [],
    seq: 0,
  };
  const db = createMemoryDb(store);
  const memoryStorage = makeMemoryStorage(options?.putObjectError);
  const service = new ClaimsPortalService({
    getSession: async () => db,
    resolveWorkspace: async (slug) => (slug === "case-a" ? { dbName: "ws_case_a" } : null),
    getPepper: () => (options && "pepper" in options ? options.pepper ?? null : PEPPER),
    now: options?.now,
    getAttachmentConfig: () =>
      options?.attachmentConfigured
        ? {
            accountId: "a",
            accessKeyId: "k",
            secretAccessKey: "s",
            bucket: "b",
            endpoint: "https://e",
          }
        : null,
    createStorage: () => memoryStorage.storage,
    checkDiskSpace: options?.checkDiskSpace ?? (async () => Number.MAX_SAFE_INTEGER),
  });
  const app = new Hono<AppBindings>();
  app.onError(handleError);
  if (options?.protection) app.use("*", options.protection.traffic);
  app.route(
    "/",
    createClaimsPortalRoutes({
      service,
      protection: options?.protection,
      requireUser: () => useUser(options?.user ?? testUser),
      workspaceScope: { async hasCurrentAdminScope(input) {
        expect(input).toEqual({ subject: testUser.subject, workspaceSlug: "case-a", dbName: "ws_case_a" });
        return options?.currentAdmin?.() ?? true;
      } },
      assertWorkspaceWritable: options?.assertWorkspaceWritable,
    }),
  );
  return { app, store, service, memoryStorage };
}

async function portalAuthorization(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  expect(response.headers.get("set-cookie")).toBeNull();
  const { sessionToken } = await response.json() as { sessionToken: string };
  expect(sessionToken).toBeTruthy();
  return `Bearer ${sessionToken}`;
}

async function openAttachmentUpload(app: Hono<AppBindings>) {
  const mint = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
  });
  expect(mint.status).toBe(200);
  const { tokenPlaintext } = await mint.json<{ tokenPlaintext: string }>();
  const open = await app.request(`/api/claims-portal/case-a/${tokenPlaintext}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
  });
  expect(open.status).toBe(200);
  const authorization = await portalAuthorization(open);
  return { path: `/api/claims-portal/case-a/${tokenPlaintext}/attachments`, authorization };
}

function jsonAttachment(bytes: Uint8Array): string {
  return JSON.stringify({
    attachmentType: "contract",
    fileName: "a.pdf",
    contentType: "application/pdf",
    bytesBase64: Buffer.from(bytes).toString("base64"),
  });
}

describe("claims-portal routes", () => {
  test("批量签发 CSV 转义名单文本并保留中文及空识别码", async () => {
    const { app, service } = makeApp();
    const firstPath = "/claims-portal/case-a/first";
    const secondPath = "/claims-portal/case-a/second";
    spyOn(service, "mintTokenBatch").mockResolvedValue([
      { tokenPlaintext: "", tokenId: "claim_access_token:first", portalPath: firstPath, name: " ＝1", identityCode: "\t@1" },
      { tokenPlaintext: "", tokenId: "claim_access_token:second", portalPath: secondPath, name: "测试债权人", identityCode: "" },
    ]);

    const res = await app.request("/api/workspaces/case-a/claims-portal/tokens:batch", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://portal.example.test" },
      body: JSON.stringify({ rosterIds: ["creditor_roster:first", "creditor_roster:second"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
    expect(csv).toBe([
      "\uFEFF名称,识别码,链接",
      `' ＝1,'\t@1,https://portal.example.test${firstPath}`,
      `测试债权人,,https://portal.example.test${secondPath}`,
      "",
    ].join("\r\n"));
  });

  test("无 pepper → mint 501 claims-portal-not-configured", async () => {
    const { app } = makeApp({ pepper: null });
    const res = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.error.code).toBe("claims-portal-not-configured");
  });

  test("无附件配置 → 上传 501 attachment-storage-not-configured", async () => {
    const { app } = makeApp({ attachmentConfigured: false });
    const mint = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    const minted = await mint.json();
    const open = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/session`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
      },
    );
    expect(open.status).toBe(200);
    const authorization = await portalAuthorization(open);

    const upload = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/attachments`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization,
        },
        body: JSON.stringify({
          attachmentType: "contract",
          fileName: "a.pdf",
          contentType: "application/pdf",
          byteSize: 10,
        }),
      },
    );
    expect(upload.status).toBe(501);
    expect((await upload.json()).error.code).toBe("attachment-storage-not-configured");
  });

  test("管理人列表不含链接明文；Bearer 可恢复原会话且到期即拒绝", async () => {
    let now = Date.parse("2026-12-05T00:00:00Z");
    const { app, store } = makeApp({ now: () => now });
    const mint = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    const minted = await mint.json();
    expect(minted.tokenPlaintext).toBeTruthy();

    const listed = await app.request("/api/workspaces/case-a/claims-portal/tokens");
    const listedBody = await listed.json();
    expect(JSON.stringify(listedBody)).not.toContain(minted.tokenPlaintext);
    expect(JSON.stringify(listedBody)).not.toContain(String(store.tokens[0]?.token_hash));
    expect(store.tokens[0]?.token_hash).toBe(hashToken(minted.tokenPlaintext, PEPPER));

    const open = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/session`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
      },
    );
    const { exp, sessionToken } = await open.clone().json() as { exp: number; sessionToken: string };
    const authorization = await portalAuthorization(open);
    const path = `/api/claims-portal/case-a/${minted.tokenPlaintext}/submission`;
    expect((await app.request(path, { headers: { cookie: `claims_portal_sess=${sessionToken}` } })).status).toBe(401);
    now = exp - 1;
    const get = await app.request(path, { headers: { authorization } });
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ exp, submission: { status: "draft" } });
    now = exp;
    const expired = await app.request(path, { headers: { authorization } });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: { code: "claims-session-invalid" } });
  });

  test("换发后旧会话下一次请求失败，无法靠打开接口区分作废或不存在的令牌", async () => {
    const { app } = makeApp();
    const mint = async () => {
      const response = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { tokenPlaintext: string };
      return `/api/claims-portal/case-a/${body.tokenPlaintext}`;
    };
    const open = (url: string, identityCode = "ID-001") => app.request(`${url}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "张三", identityCode }),
    });

    const oldUrl = await mint();
    const opened = await open(oldUrl);
    expect(opened.status).toBe(200);
    const authorization = await portalAuthorization(opened);
    const read = () => app.request(`${oldUrl}/submission`, { headers: { authorization } });
    expect((await read()).status).toBe(200);

    const newUrl = await mint();
    const unauthenticated = await app.request(`${oldUrl}/submission`);
    const denied = await read();
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual(await unauthenticated.json());
    const wrongCredentials = await open(newUrl, "wrong");
    expect(wrongCredentials.status).toBe(401);
    const failure = await wrongCredentials.json();
    const revoked = await open(oldUrl);
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toMatchObject({ error: { code: "claims-token-revoked" } });
    const refused = await open("/api/claims-portal/case-a/unknown");
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(failure);
    for (const response of [revoked, refused]) expect(response.headers.has("set-cookie")).toBe(false);
    expect((await open(newUrl)).status).toBe(200);
  });

  test("债权人补充往返端点：回复落库为 creditor_reply，GET 可见往返且不含管理人笔记", async () => {
    const { app, store } = makeApp();
    const mint = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    const minted = await mint.json();

    const open = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/session`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
      },
    );
    const authorization = await portalAuthorization(open);
    store.submissions[0]!.manager_note = "内部：勿回发给债权人";
    store.supplements.push({
      id: "claim_supplement:mgr1",
      submission_id: String(store.submissions[0]!.id),
      direction: "manager_request",
      body: "请补充银行流水",
      actor: "王管理人",
      created_at: "2025-01-10T00:00:00.000Z",
    });

    const reply = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/submission/supplement`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify({ body: "流水已补传附件" }),
      },
    );
    expect(reply.status).toBe(200);
    const replyBody = await reply.json();
    expect(replyBody.supplement.direction).toBe("creditor_reply");
    expect(replyBody.supplement.actor).toBe("张三");
    expect(store.supplements).toHaveLength(2);

    const get = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/submission`,
      { headers: { authorization } },
    );
    const body = await get.json();
    expect(body.supplements).toHaveLength(2);
    expect(body.supplements[0].direction).toBe("manager_request");
    expect(JSON.stringify(body)).not.toContain("勿回发给债权人");
    expect("managerNote" in body.submission).toBe(false);
  });

  test("跨 slug / 伪造令牌失败", async () => {
    const { app } = makeApp();
    const missing = await app.request("/api/claims-portal/nope/tok/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
    });
    expect(missing.status).toBe(404);

    const fake = await app.request("/api/claims-portal/case-a/fake-token/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
    });
    expect(fake.status).toBe(401);
    expect((await fake.json()).error.message).toBe("姓名或识别码不正确");
  });

  test("非 admin scope → 403", async () => {
    const { app } = makeApp({
      user: { ...testUser, raw: { db: "ws_case_a", ac: "participant" } },
    });
    const res = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    expect(res.status).toBe(403);
  });

  test.each([
    { db: "ws_case_a", ac: "participant" },
    { db: "ws_other", ac: "admin" },
  ])("附件 GET 拒绝非本库管理票 %j", async (raw) => {
    const { app } = makeApp({ attachmentConfigured: true, user: { ...testUser, raw } });
    const res = await app.request("/api/workspaces/case-a/claims-portal/attachments/claim_attachment:a1/download");
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("claims-portal-scope-mismatch");
  });

  test("管理人入口逐次确认当前资格，撤销后不读对象、不写入", async () => {
    const { app, store, service } = makeApp({ currentAdmin: () => false });
    const read = spyOn(service, "managerDownload");
    const base = "/api/workspaces/case-a/claims-portal/";
    for (const [method, path] of [
      ["POST", "workbook"], ["POST", "tokens"], ["POST", "tokens:batch"],
      ["DELETE", "tokens/example"], ["GET", "tokens"], ["GET", "submissions"],
      ["GET", "attachments/claim_attachment:a1/download"],
    ] as const) {
      const response = await app.request(base + path, { method });
      expect(response.status).toBe(403);
      expect((await response.json()).error.code).toBe("claims-portal-scope-mismatch");
    }
    expect(read).not.toHaveBeenCalled();
    expect(store.tokens).toHaveLength(0);
  });

  test("对象读取中管理员资格发生变化，不交付字节或文件名", async () => {
    let allowed = true;
    const { app, service } = makeApp({ currentAdmin: () => allowed });
    spyOn(service, "managerDownload").mockImplementation(async () => {
      allowed = false;
      return { body: new Uint8Array([1]), byteSize: 1, fileName: "sample.txt", contentType: "text/plain" };
    });
    const response = await app.request("/api/workspaces/case-a/claims-portal/attachments/claim_attachment:a1/download");
    expect(response.status).toBe(403);
    expect(response.headers.has("content-disposition")).toBeFalse();
    expect((await response.json()).error.code).toBe("claims-portal-scope-mismatch");
  });

  test("管理人下载缺附件配置 → 501", async () => {
    const { app } = makeApp({ attachmentConfigured: false });
    const res = await app.request(
      "/api/workspaces/case-a/claims-portal/attachments/claim_attachment:a1/download",
    );
    expect(res.status).toBe(501);
    expect((await res.json()).error.code).toBe("attachment-storage-not-configured");
  });

  test("上传和查询不公开存储键或案件库名；管理人仍可按 ID 下载", async () => {
    let readOnly = false;
    const { app, memoryStorage, store } = makeApp({
      attachmentConfigured: true,
      assertWorkspaceWritable: async () => { if (readOnly) throw new HttpError(403, "read-only", "read-only"); },
    });
    const mint = await app.request("/api/workspaces/case-a/claims-portal/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rosterId: "creditor_roster:r1" }),
    });
    const minted = await mint.json();
    const open = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/session`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "张三", identityCode: "ID-001" }),
      },
    );
    const authorization = await portalAuthorization(open);
    const fileName = "采购合同.pdf";
    const pdfBytes = new TextEncoder().encode("%PDF-1.4 mock");
    const upload = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/attachments`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization,
        },
        body: JSON.stringify({
          attachmentType: "contract",
          fileName,
          contentType: "application/pdf",
          byteSize: pdfBytes.byteLength,
          bytesBase64: Buffer.from(pdfBytes).toString("base64"),
        }),
      },
    );
    expect(upload.status).toBe(200);
    const uploaded = await upload.json();
    expect(uploaded.ok).toBe(true);
    expect(uploaded.attachment.id).toBeTruthy();
    expect(uploaded.attachment).not.toHaveProperty("storageKey");
    expect(JSON.stringify(uploaded)).not.toContain("ws_case_a");
    expect(memoryStorage.objects.size).toBe(1);

    const submission = store.submissions[0]!;
    submission.manager_note = "只供管理人留存的笔记";
    const listed = await app.request(
      `/api/claims-portal/case-a/${minted.tokenPlaintext}/submission`,
      { headers: { authorization } },
    );
    expect(listed.status).toBe(200);
    const listedBody = await listed.json();
    expect(listedBody.attachments).toEqual([uploaded.attachment]);
    expect(listedBody.submission).not.toHaveProperty("managerNote");
    expect(JSON.stringify(listedBody)).not.toContain("ws_case_a");
    expect(JSON.stringify(listedBody)).not.toContain(submission.manager_note as string);

    readOnly = true; // 模拟托管只读窗口；下载必须无需恢复写权限。
    const download = await app.request(
      `/api/workspaces/case-a/claims-portal/attachments/${uploaded.attachment.id}/download`,
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("cache-control")).toContain("no-store");
    expect(download.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(fileName)}`);
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await download.text()).toBe("%PDF-1.4 mock");
  });

  test.each(["multipart", "base64"] as const)("%s 文件 20 MiB 可上传，超出一个字节返回 413", async (format) => {
    const { app, store, memoryStorage } = makeApp({ attachmentConfigured: true });
    const { path, authorization } = await openAttachmentUpload(app);
    let declaredBytes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        declaredBytes = Number(request.headers.get("content-length"));
        return app.fetch(request);
      },
    });
    try {
      for (const size of [MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES + 1]) {
        const bytes = new Uint8Array(size);
        const headers = new Headers({ authorization });
        let body: FormData | string;
        if (format === "multipart") {
          const form = new FormData();
          form.set("attachmentType", "contract");
          form.set("file", new File([bytes], "a.pdf", { type: "application/pdf" }));
          body = form;
        } else {
          headers.set("content-type", "application/json");
          body = jsonAttachment(bytes);
        }
        const res = await fetch(new URL(path, server.url), { method: "POST", headers, body });
        expect(declaredBytes).toBeGreaterThan(MAX_ATTACHMENT_BYTES);
        if (size === MAX_ATTACHMENT_BYTES) {
          expect(res.status).toBe(200);
          expect((await res.json()).attachment.byteSize).toBe(MAX_ATTACHMENT_BYTES);
        } else {
          expect(res.status).toBe(413);
          expect((await res.json()).error.code).toBe("attachment-too-large");
        }
      }
    } finally {
      server.stop(true);
    }
    expect(memoryStorage.objects.size).toBe(1);
    expect(store.attachments).toHaveLength(1);
  });

  test("声明的请求体超限时，在磁盘查询和解析前返回 413", async () => {
    let probes = 0;
    const { app, store, memoryStorage } = makeApp({
      attachmentConfigured: true,
      checkDiskSpace: async () => { probes++; return 0; },
    });
    const { path, authorization } = await openAttachmentUpload(app);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", "content-length": String(2 * MAX_ATTACHMENT_BYTES) },
      body: "invalid json",
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("attachment-too-large");
    expect(probes).toBe(0);
    expect(memoryStorage.objects.size).toBe(0);
    expect(store.attachments).toHaveLength(0);
  });

  test.each([1, 2])("第 %i 次磁盘检查不足时返回 507，且对象和元数据均未写入", async (failingProbe) => {
    let probes = 0;
    const { app, store, memoryStorage } = makeApp({
      attachmentConfigured: true,
      checkDiskSpace: async () => ++probes === failingProbe ? 0 : Number.MAX_SAFE_INTEGER,
    });
    const { path, authorization } = await openAttachmentUpload(app);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: jsonAttachment(new Uint8Array(16)),
    });
    expect(res.status).toBe(507);
    expect((await res.json()).error.code).toBe("upload-insufficient-storage");
    expect(probes).toBe(failingProbe);
    expect(memoryStorage.objects.size).toBe(0);
    expect(store.attachments).toHaveLength(0);
  });

  test("磁盘查询故障返回固定 503 文案", async () => {
    const { app, store } = makeApp({
      attachmentConfigured: true,
      checkDiskSpace: async () => { throw new Error("mock-private-probe-details"); },
    });
    const { path, authorization } = await openAttachmentUpload(app);
    const res = await app.request(path, { method: "POST", headers: { authorization }, body: "invalid json" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("upload-storage-check-failed");
    expect(JSON.stringify(body)).not.toContain("mock-private-probe-details");
    expect(store.attachments).toHaveLength(0);
  });

  test("对象存储 507 透传，附件元数据未写入", async () => {
    const { app, store } = makeApp({
      attachmentConfigured: true,
      putObjectError: new HttpError(507, "attachment-storage-full", "附件存储空间不足，请稍后重试"),
    });
    const { path, authorization } = await openAttachmentUpload(app);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: jsonAttachment(new Uint8Array(16)),
    });
    expect(res.status).toBe(507);
    expect((await res.json()).error.code).toBe("attachment-storage-full");
    expect(store.attachments).toHaveLength(0);
  });
});

test("申报链接事前状态只返回公开信息，无需 Turnstile，使用北京时间并受公开入口限流", async () => {
  let now = Date.parse("2026-06-01T15:59:59Z");
  const verify = mock(async () => false);
  const protection = createPublicProtection({ enabled: true, verify, source: () => "192.0.2.1" });
  const { app, store, service } = makeApp({ now: () => now, protection });
  const slug = "case-a";
  const token = await service.mintToken({ workspaceDb: "ws_case_a", slug, rosterId: store.roster.id, createdBy: "管理员" });
  const path = `${token.portalPath.replace("/claims/", "/api/claims-portal/")}/status`;
  store.announcement = { case_name: "公开公告案名", filing_deadline: "2026-06-01" };
  store.caseRow = { case_name: "案件全称", acceptance_date: "2026-05-01", hiddenfield: "内部数据" };
  const get = async (route = path) => {
    const res = await app.request(route);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const body = await res.json();
    expect(JSON.stringify(body)).not.toMatch(/张三|ID-001|内部数据|roster|token_hash/u);
    return body;
  };
  expect(await get()).toEqual({ ok: true, tokenStatus: "active", caseName: "案件全称", acceptanceDate: "2026-05-01",
    effectiveFilingDeadline: "2026-06-01", isPastFilingDeadline: false, supplementFeeStandard: null });
  now += 1000;
  expect(await get()).toMatchObject({ isPastFilingDeadline: true });
  store.caseRow.filing_deadline = "2026-06-02";
  store.caseRow.supplement_fee_standard = "50 元每笔";
  expect(await get()).toMatchObject({ effectiveFilingDeadline: "2026-06-02", isPastFilingDeadline: false, supplementFeeStandard: "50 元每笔" });

  store.tokens[0]!.status = "revoked";
  expect(await get()).toEqual({ ok: true, tokenStatus: "revoked", message: "该专属申报链接已作废或已被新链接替换，请使用最新签发的专属链接" });
  store.transfers = [{ id: "claim_transfer_record:fixture", roster_id: store.roster.id, original_creditor_name: "张三", original_identity_code: "ID-001" }];
  expect(await get()).toEqual({ ok: true, tokenStatus: "transferred", message: "该专属申报链接已因债权转让作废，请使用管理人向受让人签发的新专属链接办理" });
  for (const slug of ["case-a", "unknown-case"]) {
    expect(await get(`/api/claims-portal/${slug}/unknown/status`)).toEqual({
      ok: true, tokenStatus: "invalid", message: "该专属申报链接无效，请核对管理人发送的完整链接",
    });
  }
  for (let attempt = 0; attempt < 115; attempt++) expect((await app.request(path)).status).toBe(200);
  expect((await app.request(path)).status).toBe(429);
  expect(verify).not.toHaveBeenCalled();
  expect(store.tokens[0]).toMatchObject({ opened_at: null, failure_count: 0 });
  expect(store.submissions).toHaveLength(0);
});


test("门户公开入口在访问工作区前拒绝缺少 Turnstile 的核验与写入", async () => {
  let resolved = 0;
  const service = new ClaimsPortalService({
    resolveWorkspace: async () => { resolved++; return null; },
  });
  const protection = createPublicProtection({ enabled: true, verify: async token => token === "verified" });
  const app = new Hono().onError(handleError).route("/", createClaimsPortalRoutes({ service, protection }));
  const base = "/api/claims-portal/case/unknown";
  const session = { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "测试", identityCode: "测试编码" }) };
  const missing = await app.request(base + "/session", session);
  expect(missing.status).toBe(401);
  const error = await missing.json();
  for (const suffix of ["/submission/submit", "/submission/supplement", "/attachments"]) {
    const response = await app.request(base + suffix, { method: "POST" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(error);
  }
  expect(resolved).toBe(0);
  const wrongLink = await app.request(base + "/session", {
    ...session, body: JSON.stringify({ name: "测试", identityCode: "测试编码", turnstileToken: "verified" }),
  });
  expect(wrongLink.status).toBe(401);
  expect(await wrongLink.json()).toEqual(error);
  expect(resolved).toBe(1);
});

test("私有申报开启后，只用客户文件和登记域验证会话、写入及重放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "claims-turnstile-"));
  const siteKey = "site-fixture".repeat(2);
  const secret = "server-fixture".repeat(3);
  try {
    await writeFile(join(directory, "sitekey"), siteKey + "\n", { mode: 0o600 });
    await writeFile(join(directory, "secret"), secret + "\n", { mode: 0o600 });
    const results = [
      { success: true, hostname: "unregistered.example", action: PUBLIC_ACTION.claims },
      { success: true, hostname: "app.customer.example", action: PUBLIC_ACTION.claimsWrite },
      { success: true, hostname: "app.customer.example" },
      { success: true, hostname: "app.customer.example", action: PUBLIC_ACTION.claims },
      { success: true, hostname: "app.customer.example", action: PUBLIC_ACTION.claims },
      { success: true, hostname: "app.customer.example", action: PUBLIC_ACTION.claimsWrite },
    ];
    const siteverifyRequest = Object.assign(mock(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const form = init?.body as URLSearchParams;
      expect([...form.keys()].sort()).toEqual(["response", "secret"]);
      expect(form.get("secret") === secret).toBe(true);
      return Response.json(results.shift());
    }), { preconnect: fetch.preconnect });
    const protectionOptions = {
      enabled: true,
      environment: { ...env, DEPLOYMENT_MODE: "self-host" as const, NODE_ENV: "production" as const,
        SELF_HOST_CLAIMS_TURNSTILE: "on", SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: "app.customer.example",
        TURNSTILE_SECRET: undefined, TURNSTILE_HOSTNAMES: undefined },
      claimsTurnstileDirectory: directory,
      siteverifyRequest,
      source: () => "192.0.2.17",
    };
    const { app, service, store } = makeApp({ protection: createPublicProtection(protectionOptions) });
    const link = await service.mintToken({ workspaceDb: "ws_case_a", slug: "case-a", rosterId: store.roster.id, createdBy: "test" });
    const path = "/api/claims-portal/case-a/" + link.tokenPlaintext;
    const status = await app.request(path + "/status");
    expect(status.headers.get("Cache-Control")).toBe("no-store");
    expect(status.headers.get("Referrer-Policy")).toBe("no-referrer");
    const bootstrap = await status.json();
    expect(bootstrap).toMatchObject({ tokenStatus: "active", privateTurnstileSiteKey: siteKey });
    expect(JSON.stringify(bootstrap).includes(secret)).toBe(false);
    expect(siteverifyRequest).not.toHaveBeenCalled();

    const open = (turnstileToken: string) => app.request("https://unregistered.example" + path + "/session", {
      method: "POST", headers: { "content-type": "application/json", "x-surreal-ck-public-host": "unregistered.example" },
      body: JSON.stringify({ name: store.roster.name, identityCode: store.roster.identity_code, turnstileToken }),
    });
    for (const token of ["wrong-host", "wrong-action", "missing-action"]) expect((await open(token)).status).toBe(401);
    expect(store.tokens[0]).toMatchObject({ opened_at: null, failure_count: 0 });
    const auth = await portalAuthorization(await open("one-use"));
    await service.registerAttachmentMetadata({ workspaceDb: "ws_case_a", rosterId: store.roster.id,
      attachmentType: "contract", fileName: "fixture.txt", contentType: "text/plain", byteSize: 12, allowWithoutStorageConfig: true });
    const beforeSubmit = structuredClone(store.submissions);
    expect((await open("one-use")).status).toBe(401);
    const submit = (turnstileToken: string) => app.request(path + "/submission/submit", {
      method: "POST", headers: { authorization: auth, "content-type": "application/json", "x-turnstile-token": turnstileToken },
      body: JSON.stringify({ claim_items: [{ title: "合成债权", nature: "ordinary", principal: 33 }] }),
    });
    expect((await submit("old-purpose")).status).toBe(401);
    expect(store.submissions).toEqual(beforeSubmit);
    const submission = await submit("right-purpose");
    expect(submission.status).toBe(200);
    expect(store.submissions).toMatchObject([{ status: "submitted" }]);
    expect((await submit("right-purpose")).status).toBe(401);
    expect(siteverifyRequest).toHaveBeenCalledTimes(6);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("私有申报关闭时状态可读，现有核验和写入拒绝且不向 Cloudflare 请求", async () => {
  const siteverifyRequest = Object.assign(mock(async () => Response.json({ success: true })), { preconnect: fetch.preconnect });
  const protectionOptions = {
    enabled: true,
    environment: { ...env, DEPLOYMENT_MODE: "self-host" as const, NODE_ENV: "production" as const,
      SELF_HOST_CLAIMS_TURNSTILE: undefined, SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: undefined },
    siteverifyRequest,
  };
  const { app, service, store } = makeApp({ protection: createPublicProtection(protectionOptions) });
  const link = await service.mintToken({ workspaceDb: "ws_case_a", slug: "case-a", rosterId: store.roster.id, createdBy: "test" });
  const path = "/api/claims-portal/case-a/" + link.tokenPlaintext;
  const status = await app.request(path + "/status");
  expect(status.status).toBe(200);
  const publicStatus = await status.json();
  expect(publicStatus).toMatchObject({ tokenStatus: "active" });
  expect(publicStatus).not.toHaveProperty("privateTurnstileSiteKey");
  for (const [method, suffix] of [["POST", "/session"], ["POST", "/submission/submit"], ["POST", "/submission/supplement"],
    ["POST", "/attachments"], ["POST", "/objections"], ["PUT", "/payout-account"]]) {
    const response = await app.request(path + suffix, { method, headers: { "content-type": "application/json", "x-turnstile-token": "fixture" },
      body: JSON.stringify({ name: store.roster.name, identityCode: store.roster.identity_code, turnstileToken: "fixture" }) });
    expect(response.status).toBe(401);
  }
  expect(store.tokens[0]).toMatchObject({ opened_at: null, failure_count: 0 });
  expect(store.submissions).toHaveLength(0);
  expect(siteverifyRequest).not.toHaveBeenCalled();
});
