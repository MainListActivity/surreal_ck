import { afterAll, beforeAll, expect, test } from "bun:test";
import { createMemberManager } from "./member-manager";
import { appProof, connect, deny, digest, fixture, getDbSession, local, namespace, params, prepare, readReplay, slug, state, systemName } from "./w5-selection-receipt-prototype.fixture";
import { startLocalW5Fixture, stopLocalW5Fixture } from "./w5-selection-receipt-prototype.fixture";
import { crossRunner, pairedProof } from "./w5-selection-receipt-prototype.cross";

beforeAll(startLocalW5Fixture, 30_000);
afterAll(stopLocalW5Fixture);

const localTest = test.skipIf(!local);
const crossTest = test.skipIf(!local || !crossRunner);

localTest("真实 fork：回执写入后的注入失败使两库绑定、选择时间和回执同时回滚", async () => {
  const input = await fixture("rollback");
  const system = await getDbSession(systemName);
  const before = await state(input);
  expect(before).toMatchObject({ indexes: [{}], people: [{}], receipts: [] });
  expect(await prepare(system, { ...input, emailVerified: false })).toEqual(deny);
  await expect(prepare(system, input, true)).rejects.toThrow("local proof: before commit");
  expect(await state(input)).toEqual(before);
  expect(await prepare(system, input)).toMatchObject({ kind: "first" });
  const after = await state(input);
  expect(after.indexes[0]?.subject).toBe(input.actor);
  expect(after.people[0]?.subject).toBe(input.actor);
  expect(after.indexes[0]?.last_selected_at).toEqual(after.receipts[0]?.stamp);
});

localTest("成功提交但首个回包丢失：独立连接只读恢复同一操作 ID，计数与选择时间不变", async () => {
  const input = await fixture("lost-reply");
  const lostCaller = await connect(systemName);
  try {
    // 故意丢弃首次响应（模拟上层在数据库 COMMIT 应答后、返回 HTTP 前丢掉回包）。
    await prepare(lostCaller, input);
  } finally {
    await lostCaller.close();
  }
  const committed = await state(input);
  expect(committed.receipts).toHaveLength(1);
  expect(committed.receipts[0]?.operation_id).toMatch(/^\d{13}\.[0-9a-f-]{36}$/);
  expect(committed.indexes[0]?.last_selected_at).toEqual(committed.receipts[0]?.stamp);
  const newProcessConnection = await connect(systemName);
  try {
    expect(await readReplay(newProcessConnection, input)).toMatchObject({ kind: "replay", receipt: { operation_id: committed.receipts[0]?.operation_id } });
    expect(await prepare(newProcessConnection, input)).toMatchObject({ kind: "replay", receipt: { operation_id: committed.receipts[0]?.operation_id } });
    for (const changed of [
      { route: "switch" as const }, { requestedSlug: "other-slug" }, { sourceBinding: digest("other-session") },
      { proofBinding: digest("other-proof") }, { actor: "another-subject" }, { role: "admin" as const },
    ]) {
      expect(await readReplay(newProcessConnection, { ...input, ...changed })).toEqual(deny);
      expect(await prepare(newProcessConnection, { ...input, ...changed })).toEqual(deny);
    }
  } finally {
    await newProcessConnection.close();
  }
  expect(await state(input)).toEqual(committed);
});

localTest("两条真连接并发同一 ID：一个首次提交，另一条只读确认或回报明确冲突", async () => {
  const input = await fixture("same-id");
  const a = await connect(systemName);
  const b = await connect(systemName);
  try {
    const done = await Promise.allSettled([prepare(a, input), prepare(b, input)]);
    const firsts = done.filter(result => result.status === "fulfilled" && result.value.kind === "first");
    expect(firsts).toHaveLength(1);
    for (const result of done) {
      if (result.status === "rejected") {
        expect(String(result.reason)).toMatch(/conflict|already exists|already contains|already in use/i);
      }
    }
    const beforeReplay = await state(input);
    expect(beforeReplay.people).toEqual([{ subject: input.actor }]);
    expect(beforeReplay.indexes).toHaveLength(1);
    expect(beforeReplay.receipts).toHaveLength(1);
    expect(await readReplay(b, input)).toMatchObject({ kind: "replay", receipt: { operation_id: beforeReplay.receipts[0]?.operation_id } });
    expect(await state(input)).toEqual(beforeReplay);
  } finally {
    await a.close();
    await b.close();
  }
});

localTest("生产同款成员变更：降级、恢复原角色、移除、重新加入都不能读回原回执", async () => {
  const input = await fixture("role-change", { role: "admin", bound: true });
  const system = await getDbSession(systemName);
  const manager = createMemberManager({ getDbSession, namespace });
  const change = { callerSubject: "owner-proof", slug, userId: "role-change" };
  const first = await prepare(system, input);
  expect(first).toMatchObject({ kind: "first", receipt: { role: "admin" } });
  const before = await state(input);
  expect(await manager.updateMemberRole({ ...change, isAdmin: false })).toMatchObject({ kind: "updated" });
  expect(await readReplay(system, input)).toEqual(deny);
  expect(await manager.updateMemberRole({ ...change, isAdmin: true })).toMatchObject({ kind: "updated" });
  expect(await appProof(input, false)).toBe(true);
  expect(await readReplay(system, input)).toEqual(deny);
  expect(await manager.removeMember(change)).toMatchObject({ kind: "removed" });
  expect(await readReplay(system, input)).toEqual(deny);
  expect(await manager.addMember({ callerSubject: change.callerSubject, slug, email: input.email, isAdmin: true })).toMatchObject({ kind: "added" });
  expect(await appProof(input, false)).toBe(true);
  expect(await prepare(system, input)).toEqual(deny);
  expect(await readReplay(system, input)).toEqual(deny);
  const after = await state(input);
  expect(after.indexes[0]?.last_selected_at).toEqual(before.indexes[0]?.last_selected_at);
  expect(after.receipts).toEqual(before.receipts);
});

localTest("两个都具备权限的主体碰同一 ID：冲突只读，不替换权威回执或改另一主体的选择时间", async () => {
  const first = await fixture("shared-id-first", { bound: true });
  const second = await fixture("shared-id-second", { bound: true });
  const system = await getDbSession(systemName);
  expect(await appProof(second, false)).toBe(true);
  expect(await prepare(system, first)).toMatchObject({ kind: "first" });
  const before = await state(first);
  const other = await state({ ...second, requestId: first.requestId });
  expect(await prepare(system, { ...second, requestId: first.requestId })).toEqual(deny);
  expect(await state(first)).toEqual(before);
  expect(await state({ ...second, requestId: first.requestId })).toEqual(other);
});

localTest("到期及实时配额条件变化时拒绝已有回执，不因记录存在重写 last_selected_at", async () => {
  const input = await fixture("retired", { bound: true });
  const system = await getDbSession(systemName);
  expect(await prepare(system, input)).toMatchObject({ kind: "first" });
  const before = await state(input);
  await system.query("UPDATE workspace_quota_runtime:proof SET usage_trusted = false;").collect();
  try {
    expect(await readReplay(system, input)).toEqual(deny);
    expect(await prepare(system, input)).toEqual(deny);
  } finally {
    await system.query("UPDATE workspace_quota_runtime:proof SET usage_trusted = true;").collect();
  }
  await system.query("UPDATE $receipt SET expires_at = time::now() - 1s;", params(input, false)).collect();
  expect(await readReplay(system, input)).toEqual(deny);
  expect(await prepare(system, input)).toEqual(deny);
  const after = await state(input);
  expect(after.indexes).toEqual(before.indexes);
  expect(after.receipts[0]?.operation_id).toEqual(before.receipts[0]?.operation_id);
});

crossTest("两套独立真实存储：Origin 和 IdP 都提交后丢包，重启 Workerd 恢复同一张票而不重发", () => pairedProof("cross-proof", "restart"), 45_000);
const browserTest = test.skipIf(!local || !crossRunner || process.env.RUN_LOCAL_SURREALDB_W5_BROWSER_TRANSPORT !== "1");
for (const mode of ["blocked", "headers", "body"] as const) {
  browserTest(`Chromium 隔离写重发：${mode}`, () => pairedProof(`cross-${mode}`, mode), 45_000);
}
