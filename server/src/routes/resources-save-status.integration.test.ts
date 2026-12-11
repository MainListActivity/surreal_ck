/**
 * save-status 端点真实 fork 回归（dot 复核 #797①）：FROM ONLY 真实返回形状下
 * 本人已保存记录必须读出 exists:true——路由测试的假数据曾按二维数组喂，生产过程判不存在。
 */
import { afterAll, expect, test } from "bun:test";
import { homedir } from "node:os";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { Surreal, StringRecordId } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { createResourceRoutes } from "./resources";
import { runResearchSave } from "../resources/research-save";

const opened: Surreal[] = [];
afterAll(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

async function bootWorkspace(database: string) {
  const port = 19000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "t", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch { /* wait */ }
    await Bun.sleep(50);
  }
  const db = new Surreal();
  opened.push(db);
  await db.connect(`ws://127.0.0.1:${port}/rpc`);
  await db.signin({ username: "t", password });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS test; USE NS test; DEFINE DATABASE IF NOT EXISTS ${database};`);
  await db.use({ namespace: "test", database });
  const scripts = await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:65535/jwks" });
  for (const script of scripts) await db.query(script.sql).collect();
  await db.query(`CREATE user:tester SET subject='user-tester', email='t@example.test', kind='human', is_admin=true;`).collect();
  await db.query(`DEFINE FIELD OVERWRITE created_by ON TABLE resource_item TYPE option<record<user>> DEFAULT fn::current_user();`).collect();
  await db.query(`CREATE research_session:rs1 SET status='open', query='q', context={}, resource_type='generic_note', created_resources=[], created_by=user:tester;`).collect();
  return { db, proc };
}

function useUser(subject: string): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    c.set("user", { subject, email: "t@example.test", raw: { db: "test", ac: "admin" }, rawToken: "t" } as never);
    await next();
  };
}

test("真实 fork：本人已保存记录 exists:true + resourceId；异主体/缺行 false；ONLY 单对象解析", async () => {
  const { db, proc } = await bootWorkspace("ws_status_real");
  try {
    // 用真实保存管线写入带 saveId 的资源
    const saveId = "editSession-real1";
    const events: Array<{ kind: string; resourceId?: string }> = [];
    for await (const event of runResearchSave({ session: db, callerSubject: "user-tester" }, {
      sessionId: "research_session:rs1",
      draft: {
        resourceType: "generic_note",
        title: "真实 fork 状态测试",
        summary: "摘要",
        evidence: [{ text: "证据", capturedAt: "2026-12-11T00:00:00Z", order: 0 }],
        tags: [],
      },
      saveId,
    }) as never) events.push(event as { kind: string; resourceId?: string });
    expect(events.at(-1)?.kind).toBe("done");
    const resourceId = events.at(-1)?.resourceId as string;

    // 归因补上（harness 以 root 写入 created_by=NONE；生产路径 DEFAULT $auth 自动归因）
    await db.query(`UPDATE $rid SET created_by = user:tester;`, { rid: new StringRecordId(resourceId) }).collect();

    // 端点 finally 会 close 会话——harness 共用同一真实连接，close 包成 no-op 保后续请求可用。
    const sharedSession = new Proxy(db, {
      get(target, prop) {
        if (prop === "close") return async () => {};
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const app = new Hono<AppBindings>();
    app.onError(handleError);
    app.route("/", createResourceRoutes({
      createCallerSession: async () => sharedSession,
      requireUser: () => useUser("user-tester"),
    }));

    // 本人 + 正确 sessionId：exists:true，id 一致——这正是曾因二维数组误判为 false 的路径
    const hit = await app.request(`/api/resources/research/save-status?saveId=${saveId}&sessionId=research_session:rs1`);
    expect(hit.status).toBe(200);
    const body = (await hit.json()) as { exists: boolean; resourceId?: string };
    expect(body.exists).toBe(true);
    expect(body.resourceId).toBe(resourceId);
    expect(Object.keys(body).sort()).toEqual(["exists", "resourceId"]);

    // 异主体：视同不存在
    const app2 = new Hono<AppBindings>();
    app2.onError(handleError);
    app2.route("/", createResourceRoutes({
      createCallerSession: async () => sharedSession,
      requireUser: () => useUser("user-other"),
    }));
    const other = await app2.request(`/api/resources/research/save-status?saveId=${saveId}&sessionId=research_session:rs1`);
    expect(((await other.json()) as { exists: boolean }).exists).toBe(false);

    // 正确主体错 sessionId（键材不符）：不命中
    const wrongSession = await app.request(`/api/resources/research/save-status?saveId=${saveId}&sessionId=research_session:other`);
    expect(((await wrongSession.json()) as { exists: boolean }).exists).toBe(false);

    // 从未保存的 saveId：false（真实 FROM ONLY miss 形状 [null]）
    const miss = await app.request(`/api/resources/research/save-status?saveId=editSession-never&sessionId=research_session:rs1`);
    expect(((await miss.json()) as { exists: boolean }).exists).toBe(false);
  } finally {
    proc.kill();
  }
}, 40_000);
