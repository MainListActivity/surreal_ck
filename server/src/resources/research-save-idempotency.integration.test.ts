/**
 * 幂等保存集成回归（真实 SurrealDB fork，2026-12-11 老板批准方案）：
 * 同 saveId 重放行数=1、内容原地更新、created_resources 无重复；
 * 无键旧路径行为不变（两次两行）。
 */
import { afterAll, expect, test } from "bun:test";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { runResearchSave } from "./research-save";

async function spawnSurreal() {
  const port = 19000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "t", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { url: `ws://127.0.0.1:${port}/rpc`, password, proc };
    } catch { /* wait */ }
    await Bun.sleep(50);
  }
  proc.kill();
  throw new Error("local surrealdb failed to start");
}

const opened: Surreal[] = [];
afterAll(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

async function bootWorkspace(database: string) {
  const server = await spawnSurreal();
  const db = new Surreal();
  opened.push(db);
  await db.connect(server.url);
  await db.signin({ username: "t", password: server.password });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS test; USE NS test; DEFINE DATABASE IF NOT EXISTS ${database};`);
  await db.use({ namespace: "test", database });
  const scripts = await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:65535/jwks" });
  for (const script of scripts) await db.query(script.sql).collect();
  await db.query(`CREATE user:tester SET subject='user-tester', email='t@example.test', kind='human', is_admin=true;`).collect();
  // harness 用 root 直连（非 record 用户），fn::current_user()=NONE——仅测试库放宽默认值，
  // 幂等语义本身与 PERMISSIONS/归因无关，生产写路径仍走调用者会话。
  await db.query(`DEFINE FIELD OVERWRITE created_by ON TABLE resource_item TYPE option<record<user>> DEFAULT fn::current_user();`).collect();
  await db.query(`CREATE research_session:rs1 SET status='open', query='q', context={}, resource_type='generic_note', created_resources=[], created_by=user:tester;`).collect();
  return { db, server };
}

function draftRequest(saveId?: string) {
  return {
    sessionId: "research_session:rs1",
    draft: {
      resourceType: "generic_note",
      title: "幂等测试",
      summary: "摘要v1",
      evidence: [{ text: "证据一", capturedAt: "2026-12-11T00:00:00Z", order: 0 }],
      tags: [],
    },
    ...(saveId ? { saveId } : {}),
  };
}

async function drain(gen: AsyncGenerator<{ kind: string; resourceId?: string }>) {
  const events: Array<{ kind: string; resourceId?: string }> = [];
  for await (const event of gen) events.push(event);
  return events;
}

test("同 saveId 同内容重放：行数=1、同 resourceId、created_resources 无重复（回原结果）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_a");
  try {
    const saveId = "editSession-abc123";
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest(saveId)) as never);
    expect(first.at(-1)?.kind).toBe("done");
    const resourceId = first.at(-1)?.resourceId;
    expect(resourceId).toBeTruthy();

    // 同内容重放——回原结果：同 id、不重复建行、不重复入列
    const second = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest(saveId)) as never);
    expect(second.at(-1)?.kind).toBe("done");
    expect(second.at(-1)?.resourceId).toBe(resourceId);

    const rows = await db.query("SELECT id, summary, save_digest FROM resource_item;").collect() as never as Array<Array<{ summary: string; save_digest?: string }>>;
    expect(rows[0].length).toBe(1);
    expect(typeof rows[0][0].save_digest).toBe("string");

    const sessions = await db.query("SELECT created_resources FROM research_session:rs1;").collect() as never as Array<Array<{ created_resources: unknown[] }>>;
    expect(sessions[0][0].created_resources.length).toBe(1);
  } finally {
    server.proc.kill();
  }
}, 30_000);

test("同 saveId 异内容重放：拒绝且不覆盖原内容（dot #797③）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_c");
  try {
    const saveId = "editSession-xyz789";
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest(saveId)) as never);
    expect(first.at(-1)?.kind).toBe("done");

    const changed = draftRequest(saveId);
    changed.draft.summary = "被篡改的内容";
    const second = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, changed) as never);
    expect(second.at(-1)?.kind).toBe("error");
    expect((second.at(-1) as { message?: string }).message).toContain("不会被覆盖");

    // 原内容未被覆盖
    const rows = await db.query("SELECT summary FROM resource_item;").collect() as never as Array<Array<{ summary: string }>>;
    expect(rows[0].length).toBe(1);
    expect(rows[0][0].summary).toBe("摘要v1");
  } finally {
    server.proc.kill();
  }
}, 30_000);

test("键绑主体：另一用户同 saveId 同内容落不同行（不碰撞）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_d");
  try {
    const saveId = "editSession-shared";
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest(saveId)) as never);
    const second = await drain(runResearchSave({ session: db, callerSubject: "user-other" }, draftRequest(saveId)) as never);
    expect(first.at(-1)?.kind).toBe("done");
    expect(second.at(-1)?.kind).toBe("done");
    expect(first.at(-1)?.resourceId).not.toBe(second.at(-1)?.resourceId);
    const rows = await db.query("SELECT id FROM resource_item;").collect() as never as Array<Array<unknown>>;
    expect(rows[0].length).toBe(2);
  } finally {
    server.proc.kill();
  }
}, 30_000);

test("无 saveId 旧路径：两次保存两行（行为不变）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_b");
  try {
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest()) as never);
    const second = await drain(runResearchSave({ session: db, callerSubject: "user-tester" }, draftRequest()) as never);
    expect(first.at(-1)?.kind).toBe("done");
    expect(second.at(-1)?.kind).toBe("done");
    expect(first.at(-1)?.resourceId).not.toBe(second.at(-1)?.resourceId);
    const rows = await db.query("SELECT id FROM resource_item;").collect() as never as Array<Array<unknown>>;
    expect(rows[0].length).toBe(2);
  } finally {
    server.proc.kill();
  }
}, 30_000);

test("已提交后 provider 故障+会话结束：同内容重放仍回原资源（摘要比对先行，dot 复审）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_replay");
  try {
    // 有 profile 的场景才能真正证明「不调 provider」——首轮用一个可用 provider 落库
    await db.query(`CREATE workspace_embedding_profile:default SET provider='test', model='m1', dimensions=3, version='v1';`).collect();
    let calls = 0;
    const okProvider = { embed: async () => { calls += 1; return [0.1, 0.2, 0.3]; } };
    const saveId = "editSession-replay1";
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester", embeddingProvider: okProvider }, draftRequest(saveId)) as never);
    expect(first.at(-1)?.kind).toBe("done");
    const resourceId = first.at(-1)?.resourceId;
    expect(calls).toBe(1);

    // 会话结束 + provider 故障——两个外部依赖同时不可用
    await db.query(`UPDATE research_session:rs1 SET status='completed';`).collect();
    const badProvider = { embed: async () => { calls += 1; throw new Error("provider down"); } };
    const replay = await drain(runResearchSave({ session: db, callerSubject: "user-tester", embeddingProvider: badProvider }, draftRequest(saveId)) as never);
    // 重放仍回原资源：done 且同 id，provider 未被调用
    expect(replay.at(-1)?.kind).toBe("done");
    expect(replay.at(-1)?.resourceId).toBe(resourceId);
    expect(replay.at(-1)).toMatchObject({ embeddingStatus: "reused" });
    expect(calls).toBe(1);
  } finally {
    server.proc.kill();
  }
});

test("异内容重放在 provider 调用前拒绝（不浪费计费生成）", async () => {
  const { db, server } = await bootWorkspace("ws_idem_conflict");
  try {
    await db.query(`CREATE workspace_embedding_profile:default SET provider='test', model='m1', dimensions=3, version='v1';`).collect();
    let calls = 0;
    const counting = { embed: async () => { calls += 1; return [0.1, 0.2, 0.3]; } };
    const saveId = "editSession-conflict1";
    const first = await drain(runResearchSave({ session: db, callerSubject: "user-tester", embeddingProvider: counting }, draftRequest(saveId)) as never);
    expect(first.at(-1)?.kind).toBe("done");
    expect(calls).toBe(1);
    // 同键异内容：error 且 provider 计数不变（拒绝先于生成）
    const changed = draftRequest(saveId);
    changed.draft.summary = "改动后的内容";
    const second = await drain(runResearchSave({ session: db, callerSubject: "user-tester", embeddingProvider: counting }, changed) as never);
    expect(second.at(-1)?.kind).toBe("error");
    expect(calls).toBe(1);
    // 原内容不被覆盖
    const rows = await db.query<[Array<{ summary: string }>]>("SELECT summary FROM resource_item;").collect();
    expect(rows[0].map((r) => r.summary)).toEqual(["摘要v1"]);
  } finally {
    server.proc.kill();
  }
});
