import { afterEach, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";
import { createBrowserConn, createSurrealClient, type SurrealConn } from "./surreal";
import { openOfficeRuntime } from "./office-runtime";
import { monitorWorkspaceWriteState } from "./workspace-write-state";

const binary = process.env.SURREAL_BINARY;
const cleanup: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
});

function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function signJwt(input: {
  issuer: string;
  privateKey: CryptoKey;
  namespace: string;
  database: string;
  subject: string;
  access: "admin" | "participant";
}): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: "fixture", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iss: input.issuer,
    sub: input.subject,
    ns: input.namespace,
    db: input.database,
    ac: input.access,
    email: `${input.subject}@example.test`,
    iat: now,
    exp: now + 120,
  };
  if (input.access === "admin") claims.RL = ["Owner"];
  const payload = base64url(JSON.stringify(claims));
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  ));
  return `${header}.${payload}.${base64url(signature)}`;
}

test.skipIf(!binary)("OfficeDataRuntime 从真实 workspace database 经浏览器连接读取办公室全貌", async () => {
  const port = 24000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
  const issuer = "https://vo04-office-runtime.example.test";
  const namespace = "main";
  const database = "ws_vo04_runtime";
  const proc = Bun.spawn([binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanup.push(() => proc.kill());
  const root = new Surreal();
  cleanup.push(() => root.close());
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
    await Bun.sleep(50);
  }
  const url = `ws://127.0.0.1:${port}/rpc`;
  await root.connect(url);
  await root.signin({ username: "test", password });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};`).collect();
  await root.use({ namespace, database });
  for (const script of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) {
    await root.query(script.sql.replaceAll(
      `JWT URL "${issuer}/jwks"`,
      `JWT ALGORITHM ES256 KEY ${JSON.stringify(publicKey)}`,
    )).collect();
  }
  await root.query(`
    CREATE user:owner CONTENT { subject: "owner-sub", email: "owner@example.test", display_name: "Owner", kind: "human", is_admin: true };
    CREATE user:member CONTENT { subject: "member-sub", email: "member@example.test", display_name: "Member", kind: "human", is_admin: false };
    CREATE user:ve_pm CONTENT {
      subject: "ve-pm", email: "pm@virtual.test", display_name: "项目经理", kind: "virtual", is_admin: false,
      virtual_profile: { role_key: "project-manager", role: office_role:project_manager, status: "active" }
    };
  `).collect();

  const admin = new Surreal();
  cleanup.push(() => admin.close());
  await admin.connect(url);
  await admin.authenticate(await signJwt({
    issuer, privateKey: keys.privateKey, namespace, database, subject: "owner-sub", access: "admin",
  }));
  await admin.use({ namespace, database });
  await admin.query(`
    CREATE office_meta:office CONTENT { goal: "完成年度债权申报", primary_contact: user:member, state: "active" };
    CREATE office_task:t_real CONTENT { goal: "整理债权申报材料", assignee: user:ve_pm, status: "in_progress" };
    CREATE office_message:m_real CONTENT { task: office_task:t_real, to: user:member, body: "已开始检查材料" };
    CREATE office_report:r_real CONTENT { to: user:member, task: office_task:t_real, summary: "第一份真实库报告" };
  `).collect();
  await root.query(`
    CREATE user_notification:n_real CONTENT {
      dedupe_key: "vo04-real-notification", to_user: user:member, from_employee: user:ve_pm,
      purpose: "claims-risk", title: "缺少签收单", body: "请补充 2024 年签收单", severity: "warning",
      task: office_task:t_real
    };
  `).collect();

  const client = createSurrealClient({ factory: () => createBrowserConn(new Surreal() as never) });
  const conn: SurrealConn = await client.connectSurreal({
    url,
    namespace,
    dbName: database,
    rawToken: await signJwt({ issuer, privateKey: keys.privateKey, namespace, database, subject: "member-sub", access: "participant" }),
  });
  cleanup.push(() => conn.close());
  const writable = Promise.withResolvers<void>();
  const writeState = monitorWorkspaceWriteState(conn, (status) => {
    if (status === "writable") writable.resolve();
  });
  cleanup.push(() => writeState.stop());
  await writable.promise;

  const runtime = await openOfficeRuntime({ conn, slug: "acme" });
  const snapshot = runtime.snapshot;
  expect(snapshot.status).toBe("ready");
  expect(snapshot.meta).toMatchObject({ goal: "完成年度债权申报", state: "active", primaryContactId: "user:member" });
  expect(snapshot.employees).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "user:member", isVirtual: false, displayName: "Member" }),
    expect.objectContaining({ id: "user:ve_pm", isVirtual: true, roleKey: "project-manager", status: "active" }),
  ]));
  expect(snapshot.tasks[0]).toMatchObject({ id: "office_task:t_real", status: "in_progress", assigneeId: "user:ve_pm" });
  expect(snapshot.messages[0]).toMatchObject({ id: "office_message:m_real", body: "已开始检查材料", taskId: "office_task:t_real" });
  expect(snapshot.reports[0]).toMatchObject({ id: "office_report:r_real", summary: "第一份真实库报告", taskId: "office_task:t_real" });
  expect(snapshot.notifications[0]).toMatchObject({ id: "user_notification:n_real", purpose: "claims-risk", title: "缺少签收单" });
  expect(snapshot.activity.map((item) => item.id)).toEqual(expect.arrayContaining([
    "office_task:t_real",
    "office_message:m_real",
    "office_report:r_real",
    "user_notification:n_real",
  ]));

  const resolved = await runtime.resolveNotification("user_notification:n_real", "已补充签收单");
  expect(resolved).toEqual({ ok: true });
  const [rows] = await root.query<[Array<{ resolution?: string; resolved_at?: unknown }>]>("SELECT resolution, resolved_at FROM user_notification:n_real;");
  expect(rows?.[0]?.resolution).toBe("已补充签收单");
  expect(rows?.[0]?.resolved_at).toBeTruthy();
  await runtime.close();
}, 30_000);
