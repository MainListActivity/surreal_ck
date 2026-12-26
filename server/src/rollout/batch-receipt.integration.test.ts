import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { Hono } from "hono";
import { Surreal } from "surrealdb";
import type { AppBindings } from "../hono-types";
import { ensureSystemSchema } from "../db/system-schema";
import { createOpsRolloutRoutes } from "../routes/ops-rollout";
import { handleError } from "../middleware/error";
import { RolloutGateService, type RolloutOperationRow } from "./service";
import { SurrealRolloutStore } from "./store";

const namespace = `rollout_batch_test_${crypto.randomUUID().replaceAll("-", "")}`;
const sessions: Surreal[] = [];
let engine: ReturnType<typeof Bun.spawn> | undefined;
let endpoint: string;
let auth: { username: string; password: string };
let inspector: Surreal, owner: Surreal;
let storeA: SurrealRolloutStore, storeB: SurrealRolloutStore;
let appA: Hono<AppBindings>, appB: Hono<AppBindings>;
const actorA = "example-actor-a", actorB = "example-actor-b";

async function connect() {
  const db = new Surreal();
  sessions.push(db);
  await db.connect(endpoint, { namespace, database: "_system", authentication: auth });
  return db;
}
function appFor(store: SurrealRolloutStore, subject: string) {
  return new Hono<AppBindings>().route("/", createOpsRolloutRoutes({
    service: new RolloutGateService(store),
    requireOperator: () => async (c, next) => {
      c.set("platformOperator", { subject, capabilities: ["quota.read", "rollout.manage"] });
      await next();
    },
  })).onError(handleError);
}

beforeAll(async () => {
  // 默认在 CI 自启动独立 memory fork；原 TiKV 夹具复核也只接受本机回环地址及新命名空间。
  const fixture = process.env.ROLLOUT_BATCH_FIXTURE_URL;
  if (fixture) {
    if (!/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/u.test(fixture)) throw new Error("local fixture required");
    endpoint = fixture;
    auth = { username: "root", password: "root" }; // CI disposable TiKV fixture
  } else {
    const port = await new Promise<number>((resolve, reject) => {
      const socket = createServer();
      socket.once("error", reject);
      socket.listen(0, "127.0.0.1", () => {
        const address = socket.address();
        if (!address || typeof address === "string") return reject(new Error("fixture port unavailable"));
        socket.close(() => resolve(address.port));
      });
    });
    auth = { username: "test", password: crypto.randomUUID() };
    endpoint = `ws://127.0.0.1:${port}/rpc`;
    engine = Bun.spawn([
      process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`, "start",
      "--no-banner", "--log", "none", "--allow-all", "--bind", `127.0.0.1:${port}`,
      "--user", auth.username, "--pass", auth.password, "memory",
    ], { stdout: "ignore", stderr: "ignore" });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch { /* 等测试实例 */ }
      await Bun.sleep(100);
    }
    if (!ready) throw new Error("isolated rollout fork did not start");
  }
  owner = await connect();
  await ensureSystemSchema(owner, { namespace });
  inspector = await connect();
  const dbA = await connect(), dbB = await connect();
  storeA = new SurrealRolloutStore(async () => dbA as never, namespace);
  storeB = new SurrealRolloutStore(async () => dbB as never, namespace);
  appA = appFor(storeA, actorA);
  appB = appFor(storeB, actorB);
}, 120_000);

afterAll(async () => {
  await Promise.allSettled(sessions.map(db => db.close()));
  engine?.kill("SIGTERM");
  if (engine) await engine.exited;
}, 15_000);

const base = "/api/ops/rollout/batches";
const statusPath = (key: string) => `${base}/${key}/status`;
const register = (batchKey: string, label: string, idempotencyKey: string) => ({
  batchKey, label, appRelease: "example-app", idpRelease: "example-idp", schemaRevision: "example-schema",
  legalSources: [{ sourceKey: "example", label: "Example", licenseNote: "Synthetic fixture" }],
  planMapping: [{ planKey: "example-plan", displayName: "Example", aiRate: "None", trialAllowance: null, legacySubscriptionMap: "None" }],
  allowedWorkspaces: ["example-workspace"], gaps: [], reason: "Example operation", idempotencyKey,
});
const status = (next: "active" | "closed", idempotencyKey: string) => ({ status: next, reason: "Example operation", idempotencyKey });
type Reply = { status: number; body: { status?: string; label?: string; createdBy?: string; error?: { code: string; message: string } } };
async function post(app: Hono<AppBindings>, path: string, request: unknown): Promise<Reply> {
  const response = await app.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  });
  return { status: response.status, body: await response.json() };
}
async function snapshot(key: string) {
  const [batches, operations] = await inspector.query<[Array<Record<string, unknown>>, Array<Record<string, unknown>>]>(`
    SELECT batch_key, label, status, created_by_subject, activated_by_subject, closed_by_subject, close_reason, request_digest
      FROM rollout_batch WHERE batch_key = $key;
    SELECT kind, actor_subject, idempotency_key, before_state, after_state, request_digest
      FROM rollout_operation WHERE batch_key = $key ORDER BY idempotency_key;
  `, { key }).collect();
  return { batches, operations };
}
async function assertAlignedAnchor(key: string, kind: "batch_register" | "batch_activate" | "batch_close") {
  const result = await inspector.query(`
    LET $batch = (SELECT * FROM rollout_batch WHERE batch_key = $key LIMIT 1)[0];
    LET $op = (SELECT * FROM rollout_operation WHERE batch_key = $key AND kind = $kind LIMIT 1)[0];
    RETURN $op.occurred_at = IF $kind = "batch_register" { $batch.created_at }
      ELSE IF $kind = "batch_activate" { $batch.activated_at } ELSE { $batch.closed_at };
  `, { key, kind }).collect();
  expect(result).toContain(true);
}
function latch() {
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(resolve => release = resolve);
  const ready = new Promise<void>(resolve => entered = resolve);
  return { release, entered, wait, ready };
}
async function controlledRejection(kind: "CREATE" | "UPDATE", key: string, next?: "active" | "closed") {
  await owner.query(`DEFINE EVENT batch_fixture_reject ON TABLE rollout_batch WHEN $event = "${kind}"
    AND $after.batch_key = "${key}" ${next ? `AND $after.status = "${next}"` : ""}
    THEN { THROW "synthetic fixture write rejection"; };`);
}
async function removeRejection() { await owner.query("REMOVE EVENT batch_fixture_reject ON TABLE rollout_batch;"); }
function operation(key: string, input: ReturnType<typeof status>, subject = actorA): Omit<RolloutOperationRow, "id" | "occurredAt"> {
  return {
    kind: input.status === "active" ? "batch_activate" : "batch_close",
    batchKey: key, actorSubject: subject, capability: "rollout.manage", reason: input.reason,
    requestDigest: JSON.stringify({ batchKey: key, ...input }), idempotencyKey: input.idempotencyKey, correlationId: input.idempotencyKey,
    beforeState: "draft", afterState: input.status, gate: null, workspaceId: null, workspaceSlug: null,
    beforeRevision: null, afterRevision: null,
  };
}

describe("批次及回执一致性（真实公司 fork）", () => {
  test("正常登记、流转与同键重放按已提交事实返回", async () => {
    const key = "normal-batch", req = register(key, "Example batch", "normal-register");
    expect(await post(appA, base, req)).toMatchObject({ status: 201, body: { status: "draft", createdBy: actorA } });
    expect((await post(appB, base, req)).status).toBe(409);
    expect((await post(appA, base, { ...req, label: "Other content" })).status).toBe(409);
    const active = status("active", "normal-active");
    expect(await post(appA, statusPath(key), active)).toMatchObject({ status: 200, body: { status: "active" } });
    expect(await post(appA, statusPath(key), active)).toMatchObject({ status: 200, body: { status: "active" } });
    expect((await post(appA, statusPath(key), { ...active, reason: "Other input" })).status).toBe(409);
    expect((await post(appB, statusPath(key), active)).status).toBe(409);
    const close = status("closed", "normal-closed");
    expect(await post(appB, statusPath(key), close)).toMatchObject({ status: 200, body: { status: "closed" } });
    expect(await post(appB, statusPath(key), close)).toMatchObject({ status: 200, body: { status: "closed" } });
    expect(await post(appA, statusPath(key), active)).toMatchObject({ status: 409, body: { error: { message: expect.stringContaining("原操作已生效") } } });
    expect(await post(appA, base, req)).toMatchObject({ status: 201, body: { status: "closed", createdBy: actorA } });
    const data = await snapshot(key);
    expect(data.batches).toHaveLength(1);
    expect(data.operations).toHaveLength(3);
    for (const kind of ["batch_register", "batch_activate", "batch_close"] as const) await assertAlignedAnchor(key, kind);
  }, 20_000);

  test("登记后段拒绝不遗留单独回执，解除后同键可完成", async () => {
    const key = "reject-register", req = register(key, "Example registration", "reject-register-key");
    await controlledRejection("CREATE", key);
    try {
      expect((await post(appA, base, req)).status).toBeGreaterThanOrEqual(400);
      expect(await snapshot(key)).toEqual({ batches: [], operations: [] });
    } finally { await removeRejection(); }
    expect(await post(appA, base, req)).toMatchObject({ status: 201, body: { status: "draft" } });
    const data = await snapshot(key);
    expect(data.batches).toHaveLength(1);
    expect(data.operations).toHaveLength(1);
    expect(data.operations[0]).toMatchObject({ kind: "batch_register", idempotency_key: req.idempotencyKey, after_state: "draft" });
  }, 20_000);

  for (const target of ["active", "closed"] as const) {
    test(`流转至 ${target} 的后段拒绝保持原状态，解除后同键只提交一次`, async () => {
      const key = `reject-${target}`, req = status(target, `reject-${target}-key`);
      expect((await post(appA, base, register(key, "Example transition", `register-${target}`))).status).toBe(201);
      if (target === "closed") expect((await post(appA, statusPath(key), status("active", "prepare-close"))).status).toBe(200);
      const before = await snapshot(key);
      await controlledRejection("UPDATE", key, target);
      try {
        expect((await post(appA, statusPath(key), req)).status).toBeGreaterThanOrEqual(400);
        expect(await snapshot(key)).toEqual(before);
      } finally { await removeRejection(); }
      expect(await post(appA, statusPath(key), req)).toMatchObject({ status: 200, body: { status: target } });
      expect(await post(appA, statusPath(key), req)).toMatchObject({ status: 200, body: { status: target } });
      const after = await snapshot(key);
      expect(after.batches[0]?.status).toBe(target);
      expect(after.operations).toHaveLength(before.operations.length + 1);
      expect(after.operations.filter(op => op.idempotency_key === req.idempotencyKey)).toHaveLength(1);
    }, 20_000);
  }

  test("同名登记的竞争只保留成功请求及对应回执", async () => {
    const key = "compete-register", a = register(key, "First", "compete-register-a"), b = register(key, "Second", "compete-register-b");
    const wait = latch(), original = storeA.insertBatch.bind(storeA);
    storeA.insertBatch = async (...args) => { wait.entered(); await wait.wait; return original(...args); };
    const pending = post(appA, base, a);
    try {
      await Promise.race([wait.ready, pending.then(() => { throw new Error("transaction boundary not reached"); })]);
      expect(await snapshot(key)).toEqual({ batches: [], operations: [] });
      expect(await post(appB, base, b)).toMatchObject({ status: 201, body: { label: "Second" } });
      wait.release();
      expect((await pending).status).toBe(409);
      expect((await post(appA, base, a)).status).toBe(409);
      const data = await snapshot(key);
      expect(data.batches).toHaveLength(1);
      expect(data.batches[0]).toMatchObject({ label: "Second", created_by_subject: actorB });
      expect(data.operations).toHaveLength(1);
      expect(data.operations[0]).toMatchObject({ actor_subject: actorB, idempotency_key: b.idempotencyKey });
    } finally { wait.release(); await pending; storeA.insertBatch = original; }
  }, 20_000);

  test("同操作者同键并发登记收敛为一条批次及回执", async () => {
    const key = "same-register", input = register(key, "Same example", "same-register-key");
    const wait = latch(), original = storeA.insertBatch.bind(storeA);
    storeA.insertBatch = async (...args) => { wait.entered(); await wait.wait; return original(...args); };
    const pending = post(appA, base, input);
    try {
      await Promise.race([wait.ready, pending.then(() => { throw new Error("transaction boundary not reached"); })]);
      expect((await post(appFor(storeB, actorA), base, input)).status).toBe(201);
      wait.release();
      expect(await pending).toMatchObject({ status: 201, body: { label: "Same example" } });
      const data = await snapshot(key);
      expect(data.batches).toHaveLength(1);
      expect(data.operations).toHaveLength(1);
    } finally { wait.release(); await pending; storeA.insertBatch = original; }
  }, 20_000);

  test("同键并发流转收敛为一次状态变更", async () => {
    const key = "same-transition", input = status("active", "same-transition-key");
    expect((await post(appA, base, register(key, "Example transition", "same-transition-register"))).status).toBe(201);
    const wait = latch(), original = storeA.transitionBatch.bind(storeA);
    storeA.transitionBatch = async (...args) => { wait.entered(); await wait.wait; return original(...args); };
    const pending = post(appA, statusPath(key), input);
    try {
      await Promise.race([wait.ready, pending.then(() => { throw new Error("transaction boundary not reached"); })]);
      expect(await post(appFor(storeB, actorA), statusPath(key), input)).toMatchObject({ status: 200, body: { status: "active" } });
      wait.release();
      expect(await pending).toMatchObject({ status: 200, body: { status: "active" } });
      expect((await snapshot(key)).operations).toHaveLength(2);
      await assertAlignedAnchor(key, "batch_activate");
    } finally { wait.release(); await pending; storeA.transitionBatch = original; }
  }, 20_000);

  test("批次状态竞争不记录未生效的操作，也不把他人状态当作本次结果", async () => {
    const key = "compete-status", a = status("active", "compete-status-a"), b = status("closed", "compete-status-b");
    expect((await post(appA, base, register(key, "Example CAS", "compete-status-register"))).status).toBe(201);
    const wait = latch(), original = storeA.transitionBatch.bind(storeA);
    storeA.transitionBatch = async (...args) => { wait.entered(); await wait.wait; return original(...args); };
    const pending = post(appA, statusPath(key), a);
    try {
      await Promise.race([wait.ready, pending.then(() => { throw new Error("transaction boundary not reached"); })]);
      expect((await snapshot(key)).operations).toHaveLength(1);
      expect(await post(appB, statusPath(key), b)).toMatchObject({ status: 200, body: { status: "closed" } });
      wait.release();
      expect((await pending).status).toBe(409);
      expect((await post(appA, statusPath(key), a)).status).toBe(409);
      const data = await snapshot(key);
      expect(data.batches[0]).toMatchObject({ status: "closed", closed_by_subject: actorB });
      expect(data.operations).toHaveLength(2);
      expect(data.operations.some(op => op.idempotency_key === a.idempotencyKey)).toBe(false);
    } finally { wait.release(); await pending; storeA.transitionBatch = original; }
  }, 20_000);

  test("提交响应丢失不自动重复执行，同键重入核对实际回执", async () => {
    const key = "response-unknown", reg = register(key, "Example result", "unknown-register");
    const originalInsert = storeA.insertBatch.bind(storeA);
    let writes = 0;
    storeA.insertBatch = async (...args) => {
      writes++;
      expect(await originalInsert(...args)).toBe("ok");
      throw new Error("synthetic response lost after committed registration");
    };
    try {
      expect((await post(appA, base, reg)).status).toBe(500);
      expect(await post(appA, base, reg)).toMatchObject({ status: 201, body: { status: "draft" } });
      expect(writes).toBe(1);
      expect((await snapshot(key)).operations).toHaveLength(1);
    } finally { storeA.insertBatch = originalInsert; }
    const next = status("active", "unknown-activate"), originalTransition = storeA.transitionBatch.bind(storeA);
    writes = 0;
    storeA.transitionBatch = async (...args) => {
      writes++;
      expect(await originalTransition(...args)).toBe("ok");
      throw new Error("synthetic response lost after committed transition");
    };
    try {
      expect((await post(appA, statusPath(key), next)).status).toBe(500);
      expect(await post(appA, statusPath(key), next)).toMatchObject({ status: 200, body: { status: "active" } });
      expect(writes).toBe(1);
      expect((await snapshot(key)).operations).toHaveLength(2);
    } finally { storeA.transitionBatch = originalTransition; }
  }, 20_000);

  test("既有回执按可核对的状态记录处理，歧义记录不写入或猜测", async () => {
    const orphan = register("historical-registration", "Example", "orphan-register-key");
    expect(await storeA.insertOperation({
      ...operation(orphan.batchKey, status("active", orphan.idempotencyKey)),
      kind: "batch_register", beforeState: null, afterState: "draft", requestDigest: JSON.stringify(orphan),
    })).toBe("ok");
    expect((await post(appA, base, orphan)).status).toBe(409);
    expect((await snapshot(orphan.batchKey)).batches).toHaveLength(0);
    for (const ambiguous of [false, true]) {
      const key = ambiguous ? "historic-ambiguous" : "historic-confirmed";
      const one = status("active", `${key}-one`), two = status("active", `${key}-two`);
      expect((await post(appA, base, register(key, "Example historical", `${key}-register`))).status).toBe(201);
      expect(await storeA.insertOperation(operation(key, one))).toBe("ok");
      expect((await post(appA, statusPath(key), one)).status).toBe(409);
      if (ambiguous) expect(await storeA.insertOperation(operation(key, two))).toBe("ok");
      // 只构造本地旧版历史形态：旧操作回执先提交、旧状态写入发生于另一时刻。
      await Bun.sleep(5);
      await owner.query(`UPDATE rollout_batch SET status = "active", activated_by_subject = $actor,
        activated_at = time::now() WHERE batch_key = $key;`, { actor: actorA, key });
      const before = await snapshot(key);
      expect((await post(appA, statusPath(key), one)).status).toBe(ambiguous ? 409 : 200);
      if (ambiguous) expect((await post(appA, statusPath(key), two)).status).toBe(409);
      expect(await snapshot(key)).toEqual(before);
    }
  }, 20_000);
});
