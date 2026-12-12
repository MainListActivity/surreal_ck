/**
 * RR-012：资源检索保存确认的专用窄入口。
 *
 * 只有一个 endpoint —— POST /api/resources/research/save（SSE）。
 * 它存在的唯一理由是 embedding provider key 必须留在服务端；其余资源读写
 * 一律由浏览器直连 SurrealDB 完成，这里**不**提供通用资源 CRUD、
 * embedding enqueue、retry 或 reindex endpoint。
 */
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import type { CallerSessionFactory } from "./ai-chat";
import { runResearchSave, type EmbeddingProvider } from "../resources/research-save";
import { closeSurrealBounded } from "../db/surreal-close";

export type ResourceRoutesDeps = {
  /** 用调用者 OIDC token authenticate 出 SurrealDB workspace 会话；保存写入全部走它。 */
  createCallerSession: CallerSessionFactory;
  /** 服务端持 key 的 embedding 生成器；未配置时有 profile 的 workspace 保存会以 error 事件失败。 */
  embeddingProvider?: EmbeddingProvider;
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  requireUser?: () => MiddlewareHandler<AppBindings>;
};

export function createResourceRoutes(deps: ResourceRoutesDeps) {
  const requireUser = deps.requireUser ?? requireOidc;

  return new Hono<AppBindings>()
    .get("/api/resources/research/save-status", requireUser(), async (c) => {
      // 断线查回（2026-12-11 老板批准方案）：只回存在性与资源 id，不回内容；
      // 只能查自己的——行 created_by 必须解析到调用者 subject，否则视同不存在。
      const saveId = (c.req.query("saveId") ?? "").trim();
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(saveId)) {
        throw new HttpError(400, "save-status-save-id-invalid", "saveId 格式不合法");
      }
      // 键绑主体+会话（与写入侧同一键材）：sessionId 必参，跨会话同键不命中。
      const sessionId = (c.req.query("sessionId") ?? "").trim();
      if (!sessionId) {
        throw new HttpError(400, "save-status-session-id-invalid", "sessionId 不能为空");
      }
      c.header("Cache-Control", "no-store");
      let session;
      try {
        session = await deps.createCallerSession(c.var.user.rawToken);
      } catch (error) {
        throw new HttpError(403, "research-save-signin-failed", "Failed to sign in to workspace with caller token", {
          cause: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        const { createHash } = await import("node:crypto");
        const rid = `resource_item:u_${createHash("sha256").update(`save:${c.var.user.subject}:${sessionId}:${saveId}`, "utf8").digest("hex")}`;
        const rows = await session.query<Array<{ id: unknown; creator_subject?: string } | null>>(
          "SELECT id, created_by.subject AS creator_subject FROM ONLY $rid;",
          { rid: new (await import("surrealdb")).StringRecordId(rid) },
        );
        // FROM ONLY 返回单对象或 null（真实 fork 实证），不是二维数组。
        const row = rows?.[0];
        // 只能查自己的：归因不符视同不存在（不泄露他人资源存在性）。
        if (!row || row.creator_subject !== c.var.user.subject) {
          return c.json({ exists: false });
        }
        return c.json({ exists: true, resourceId: String(row.id) });
      } finally {
        await closeSurrealBounded(session);
      }
    })
    .post("/api/resources/research/save", requireUser(), async (c) => {
    const database = c.var.user.raw.db;
    const checkWritable = typeof database === "string" && deps.assertWorkspaceWritable
      ? () => deps.assertWorkspaceWritable!(database)
      : undefined;
    await checkWritable?.();
    const body = await c.req.json().catch(() => null);

    let session;
    try {
      session = await deps.createCallerSession(c.var.user.rawToken);
    } catch (error) {
      throw new HttpError(403, "research-save-signin-failed", "Failed to sign in to workspace with caller token", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    return streamSSE(c, async (stream) => {
      try {
        for await (const event of runResearchSave(
          { session, callerSubject: c.var.user.subject, embeddingProvider: deps.embeddingProvider, checkWritable },
          body,
        )) {
          await stream.writeSSE({ event: event.kind, data: JSON.stringify(event) });
        }
      } finally {
        await closeSurrealBounded(session);
      }
    });
  });
}
