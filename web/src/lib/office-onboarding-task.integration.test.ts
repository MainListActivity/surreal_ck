import { afterEach, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { StringRecordId, Surreal } from "surrealdb";
import { createBrowserConn, createSurrealClient, type SurrealConn } from "./surreal";
import { createAssignedTask } from "./office-onboarding";

/**
 * createAssignedTask 对真实 fork 的契约测试：office_task.parent 是
 * option<record<office_task>>，无父任务时客户端必须写 NONE（缺省键），
 * 写 NULL 会被 coercion 拒绝（生产实测发现的缺陷形态）。
 * 需要 SURREAL_BINARY（quality-gate 注入）；无二进制时 skip。
 */

const binary = process.env.SURREAL_BINARY;
const cleanup: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
});

function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binaryText = "";
  for (const byte of bytes) binaryText += String.fromCharCode(byte);
  return btoa(binaryText).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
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

test.skipIf(!binary)("createAssignedTask 无父任务写入 NONE 而非 NULL，有父任务正确落 record，重放幂等", async () => {
  const port = 25000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
  const issuer = "https://vo06-task-create.example.test";
  const namespace = "main";
  const database = "ws_vo06_task";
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
    CREATE user:ve_analyst CONTENT {
      subject: "ve-analyst", email: "analyst@virtual.test", display_name: "数据分析师", kind: "virtual", is_admin: false,
      virtual_profile: { role_key: "data-analyst", role: office_role:data_analyst, status: "active" }
    };
  `).collect();

  const client = createSurrealClient({ factory: () => createBrowserConn(new Surreal() as never) });
  const conn: SurrealConn = await client.connectSurreal({
    url,
    namespace,
    dbName: database,
    rawToken: await signJwt({ issuer, privateKey: keys.privateKey, namespace, database, subject: "owner-sub", access: "admin" }),
  });
  cleanup.push(() => conn.close());

  // 无父任务：必须成功（生产缺陷形态是写 NULL 被 coercion 拒）
  const orphanId = await createAssignedTask(conn, {
    assigneeId: "user:ve_analyst", goal: "分析 ent_债权清单", brief: { analysis: { table: "ent_债权清单" } },
  });
  const [orphanRows] = await root.query<[Array<{ depth: number; no_parent: boolean }>]>(
    "SELECT depth, (parent = NONE) AS no_parent FROM office_task WHERE id = $id;",
    { id: new StringRecordId(String(orphanId)) },
  );
  const orphan = Array.isArray(orphanRows) ? orphanRows[0] : undefined;
  expect(orphan).toBeDefined();
  expect(orphan!.depth).toBe(0);
  expect(orphan!.no_parent).toBe(true);

  // 同键重放：不增生行
  const replay = await createAssignedTask(conn, {
    assigneeId: "user:ve_analyst", goal: "分析 ent_债权清单", brief: { analysis: { table: "ent_债权清单" } },
  });
  expect(replay).toBe(orphanId);
  const [countRows] = await root.query<[Array<{ c: number }>]>(
    "SELECT count() AS c FROM office_task WHERE id = $id GROUP ALL;",
    { id: new StringRecordId(String(orphanId)) },
  );
  expect((Array.isArray(countRows) ? countRows[0] : undefined)?.c ?? 1).toBe(1);

  // 有父任务：record 正确落库、depth=1
  const childId = await createAssignedTask(conn, {
    assigneeId: "user:ve_analyst", goal: "子任务", brief: {},
    parentId: String(orphanId),
  });
  const [childRows] = await root.query<[Array<{ depth: number; parent?: string }>]>(
    "SELECT depth, parent FROM office_task WHERE id = $id;",
    { id: new StringRecordId(String(childId)) },
  );
  const child = Array.isArray(childRows) ? childRows[0] : undefined;
  expect(child?.depth).toBe(1);
  expect(String(child?.parent)).toBe(String(orphanId));
});
