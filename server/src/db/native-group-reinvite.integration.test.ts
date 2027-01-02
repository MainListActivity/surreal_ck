// 真公司 fork / 隔离合成工作区、真实 participant RECORD JWT；不访问生产或真实用户。
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const hex = () => randomBytes(32).toString("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Group = { id: string; name: string; creator: string; roster: string[] };
type Outgoing = { member: string; state: string; invite_generation: string; invite_expires_unix?: number; previously_rejected: boolean };
type View = { group: Group; revision: number; own_state: string; joined: { member: string; epoch: string; lease_expires_unix: number }[]; outgoing?: Outgoing[] };
type Invite = { group: Group; expires_unix: number; invite_generation?: string };
type Sync = { invites: Invite[]; groups: (View | { id: string; status: "unavailable" })[]; server_unix: number };
async function rpc<T>(db: Surreal, op: string, input: Record<string, unknown> = {}): Promise<T> {
  const [value] = await db.query<[T]>("RETURN fn::group_control_call($op, $input);", { op, input }).collect();
  return value;
}
const sync = (db: Surreal, versioned = true, groups: { room: string; proof: string }[] = []) => rpc<Sync>(db, versioned ? "sync_v2" : "sync", { members: [], groups });
const create = (db: Surreal, name: string, members: string[], proof: string, nonce = hex()) => rpc<View>(db, "create", { name, members, proof, nonce });
const outgoing = (view: View, member: string): Outgoing => {
  const row = view.outgoing?.find(m => m.member === member);
  if (!row) throw new Error("expected creator-only invitation row missing");
  return row;
};
const invite = (state: Sync, room: string) => state.invites.find(i => i.group.id === room);
const joinSeat = (db: Surreal, room: string, proof: string, generation?: string, previous_epoch = "") =>
  rpc<View>(db, generation === undefined ? "join" : "join_v2", { room, proof, previous_epoch, ...(generation === undefined ? {} : { invite_generation: generation }) });
const newRequest = (room: string, proof: string, recipient: string, expected_invitation = "", acknowledge_rejection = false) =>
  ({ room, proof, recipient, expected_invitation, nonce: hex(), acknowledge_rejection });
const reinvite = (db: Surreal, input: ReturnType<typeof newRequest>) => rpc<View>(db, "reinvite", input);
const noPrivate = (value: unknown) => expect(/proof_hash|reinvite_nonce_hash|reinvite_from|"proof"/u.test(JSON.stringify(value))).toBe(false);
// 严格比较私有夹具状态；失败只显示布尔，不让 proof 摘要、nonce 摘要、SDP 或原始收件箱出现在 CI 日志。
const samePrivate = (actual: unknown, expected: unknown) => expect(isDeepStrictEqual(actual, expected)).toBe(true);

localTest("128 补邀：同群同席独立代次、真实并发、过期重放、提醒、持久限频及工作区隔离", async () => {
  const binary = process.env.SURREAL_BINARY;
  if (!binary) throw new Error("company fork binary required");
  const directory = await mkdtemp(join(tmpdir(), "ck-native-group-reinvite-"));
  const fork = startMemorySurrealFork(binary, { allowAll: true, storage: `rocksdb:${join(directory, "data")}` });
  const clients: Surreal[] = [];
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportJWK(keys.publicKey);
  const jwks = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: request => new URL(request.url).pathname === "/jwks"
      ? Response.json({ keys: [{ ...publicKey, kid: "fixture", alg: "ES256" }] })
      : new Response(null, { status: 404 }),
  });
  const issuer = `http://127.0.0.1:${jwks.port}`;
  try {
    await fork.ready();
    const scripts = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
    const migration = scripts.find(m => m.name === "128-native-group-reinvite.surql");
    expect(migration?.version).toBe(128);
    if (!migration) throw new Error("migration missing");
    const scopeA = { namespace: "main", database: "group_reinvite_a" };
    const scopeB = { namespace: "main", database: "group_reinvite_b" };
    async function setup(scope: typeof scopeA, version: number) {
      const root = await fork.connect(scope);
      const query = (sql: string, params?: Record<string, unknown>) => root.query(sql, params).collect();
      for (const m of scripts.filter(m => m.version <= version)) await query(await materializeWorkspaceMigrationSql({ query }, m));
      await query("UPSERT workspace_write_state:current SET hosted = false;");
      await query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version });
      for (const key of ["a", "b", "c", "d", "e", "f", "g", "h", "disabled"]) {
        await query("CREATE type::record('user', $key) SET email = $email, subject = $key, kind = 'human', is_admin = false;", { key, email: `${key}@example.test` });
      }
      return root;
    }
    async function member(scope: typeof scopeA, key: string, access: "participant" | "admin" = "participant") {
      const client = new Surreal(); clients.push(client);
      await client.connect(fork.url, { ...scope, reconnect: false });
      const token = await new SignJWT({ ns: scope.namespace, db: scope.database, ac: access, RL: [access === "admin" ? "Owner" : "Editor"], email: `${key}@example.test` })
        .setSubject(key).setIssuer(issuer).setExpirationTime("5m").setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      await client.authenticate(token);
      return client;
    }
    const root = await setup(scopeA, 127);
    await root.query("UPDATE user:g SET is_admin = true;").collect();
    const [a, a2, b, c, d, e, f, h, denied, owner] = await Promise.all([
      member(scopeA, "a"), member(scopeA, "a"), member(scopeA, "b"), member(scopeA, "c"), member(scopeA, "d"),
      member(scopeA, "e"), member(scopeA, "f"), member(scopeA, "h"), member(scopeA, "disabled"), member(scopeA, "g", "admin"),
    ]);
    // 登录守卫拒绝已停用身份；先建立真实合成会话再停用，验证在途会话仍被新能力门禁拒绝。
    await root.query("UPDATE user:disabled SET disabled_at = time::now();").collect();
    const clock = async () => (await root.query<[number]>("RETURN time::unix(time::now());").collect())[0];
    const roomRow = async (room: string) => (await root.query<[unknown]>("SELECT * FROM ONLY type::record('native_group_room', $room);", { room }).collect())[0];
    const inboxRow = async (recipient: string) => (await root.query<[unknown]>("SELECT * FROM ONLY type::record('native_group_inbox', type::record('user', $recipient));", { recipient }).collect())[0];
    const roomEvidence = async (room: string, target: string) => (await root.query<[unknown]>(`LET $r = SELECT * FROM ONLY type::record('native_group_room', $room);
      RETURN { group: fn::group_control_meta($r), others: array::filter($r.members, |$m| <string>record::id($m.member) != $target),
        edges: $r.edges, initial_deadline: $r.invite_until, room_deadline: $r.expires_at };`, { room, target }).collect()).at(-1);
    const rateRows = async (actor: string) => (await root.query<[unknown[]]>("SELECT * FROM native_group_rate WHERE record::id(id)[0] = type::record('user', $actor) ORDER BY id;", { actor }).collect())[0];
    const rateCount = async (actor: string, bucket: string) => (await root.query<[number | undefined]>("SELECT VALUE count FROM ONLY type::record('native_group_rate', [type::record('user', $actor), $bucket]);", { actor, bucket }).collect())[0] ?? undefined;
    const expireCooldown = (actor: string, recipient: string) => root.query("UPDATE type::record('native_group_rate', [type::record('user', $actor), string::join(':', 'reinvite_cooldown', $recipient)]) SET expires_at = time::now() - 1s;", { actor, recipient }).collect();
    // 真实时间夹具仅推进已生成的隔离数据截止，生产120秒常量与逻辑不改变；避免在CI真实睡眠一分钟。
    const expireSupplement = (room: string, recipient: string) => root.query(`UPDATE type::record('native_group_room', $room) SET members = array::map(members, |$m| IF <string>record::id($m.member) = $recipient {
      { member: $m.member, state: $m.state, invite_generation: $m.invite_generation, invite_until: time::now()-1s,
        reinvite_from: $m.reinvite_from, reinvite_nonce_hash: $m.reinvite_nonce_hash, previously_rejected: $m.previously_rejected };
    } ELSE { $m; });`, { room, recipient }).collect();
    const assertTtl = (view: View, memberKey: string, before: number, after: number) => {
      const expiry = outgoing(view, memberKey).invite_expires_unix!;
      expect(expiry).toBeGreaterThanOrEqual(before + 120);
      expect(expiry).toBeLessThanOrEqual(after + 120);
    };
    expect(await a.query("RETURN fn::group_control_capability();").collect()).toEqual(["group_control_v1"]);
    await expect(a.query("RETURN fn::group_control_reinvite_capability();").collect()).rejects.toThrow();
    // 127中未发出邀请（收件箱正满）的成员也保留原名单，不另建群。
    await root.query(`UPSERT type::record('native_group_inbox', user:f) SET
      entries = array::map($rooms, |$id| { room: $id, expires_at: time::now()+120s }), expires_at = time::now()+120s;`,
      { rooms: Array.from({ length: 64 }, hex) }).collect();
    const ap = hex(), bp = hex(), nonce = hex(), p2 = hex(), p3 = hex();
    const roster = ["b", "c", "d", "e", "f", "g", "h"];
    const main = await create(a, "合成原群", roster, ap, nonce);
    const room = main.group.id;
    const other = await create(a, "另一合成群", ["b", "c", "d"], p2);
    const third = await create(a, "第三合成群", ["c", "d"], p3);
    expect(outgoing(main, "f").state).toBe("unavailable");
    expect(Object.keys(outgoing(main, "c")).sort()).toEqual(["member", "state"]);
    const initial = invite(await sync(b, false), room)!;
    expect(Object.keys(initial).sort()).toEqual(["expires_unix", "group"]);
    const bView = await joinSeat(b, room, bp);
    expect(await rpc<{ status: string }>(c, "reject", { room, proof: hex() })).toEqual({ status: "rejected" });
    expect(outgoing(await rpc<View>(a, "revoke", { room, proof: ap, recipient: "d" }), "d").state).toBe("revoked");
    const originalEpoch = bView.joined.find(m => m.member === "b")!.epoch;
    const offer = JSON.stringify({ type: "offer", sdp: `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:${hex().slice(0, 16)}\r\na=ice-pwd:${hex()}\r\n` });
    await rpc(a, "offer", { room, proof: ap, peer_epoch: originalEpoch, attempt: 1, nonce: hex(), route: "direct", sdp: offer, hash: hash(offer) });
    const signalBefore = (await rpc<{ signals: unknown[] }>(b, "poll", { room, proof: bp })).signals;
    expect(signalBefore).toHaveLength(1);
    type DbInfo = { tables: Record<string, string>; functions: Record<string, string> };
    const [before] = await root.query<[DbInfo]>("INFO FOR DB;").collect();
    await root.query(migration.sql).collect();
    await root.query("UPSERT schema_version:current CONTENT { version: 128, applied_at: time::now() };").collect();
    const [after] = await root.query<[DbInfo]>("INFO FOR DB;").collect();
    expect(after.tables).toEqual(before.tables);
    for (const suffix of ["group_control_actor", "group_control_create", "group_control_capability", "group_control_sdp", "group_control_poll", "group_control_gc", "group_control_save", "meeting_renew"]) {
      const k = Object.keys(before.functions).find(key => key === suffix || key === `fn::${suffix}`)!;
      expect(typeof before.functions[k]).toBe("string"); expect(after.functions[k]).toBe(before.functions[k]);
    }
    // 重复执行迁移没有改写旧数据和初邀合同。
    const preReapply = await roomRow(room);
    await root.query(migration.sql).collect();
    samePrivate(await roomRow(room), preReapply);
    expect(await a.query("RETURN fn::group_control_capability(); RETURN fn::group_control_reinvite_capability();").collect()).toEqual(["group_control_v1", "group_control_reinvite_v1"]);
    expect((await create(a, "合成原群", roster, ap, nonce)).group).toEqual(main.group);
    await expect(owner.query("RETURN fn::group_control_reinvite_capability();").collect()).rejects.toThrow("group:denied");
    await expect(denied.query("RETURN fn::group_control_reinvite_capability();").collect()).rejects.toThrow("group:denied");
    await expect(b.query("RETURN fn::group_control_reinvite($auth.id, {});").collect()).rejects.toThrow();
    expect(await b.query("SELECT VALUE id FROM native_group_room; SELECT VALUE id FROM native_group_inbox;").collect()).toEqual([[], []]);
    const creatorView = (await sync(a, true, [{ room, proof: ap }])).groups[0] as View;
    expect(outgoing(creatorView, "c")).toMatchObject({ state: "rejected", invite_generation: "", previously_rejected: true });
    expect(outgoing(creatorView, "d")).toMatchObject({ state: "revoked", invite_generation: "", previously_rejected: false });
    expect((await sync(b, true, [{ room, proof: bp }])).groups[0]).not.toHaveProperty("outgoing");
    expect(Object.keys(invite(await sync(e, false), room)!).sort()).toEqual(["expires_unix", "group"]);
    expect(invite(await sync(e), room)?.invite_generation).toBe("");
    noPrivate(creatorView);

    const preInvalid = await roomRow(room);
    await expect(reinvite(b, newRequest(room, bp, "c", "", true))).rejects.toThrow("group:denied");
    await expect(reinvite(a, newRequest(room, hex(), "c", "", true))).rejects.toThrow("group:denied");
    await expect(reinvite(a, newRequest(room, ap, "disabled"))).rejects.toThrow("group:unavailable");
    await expect(reinvite(a, newRequest(room, ap, "b"))).rejects.toThrow("group:conflict");
    await expect(reinvite(a, newRequest(room, ap, "e"))).rejects.toThrow("group:conflict");
    await expect(reinvite(a, newRequest(room, ap, "c", "", true))).rejects.toThrow("group:rate_limited");
    await expect(reinvite(a, newRequest(room, ap, "f"))).rejects.toThrow("group:unavailable");
    samePrivate(await roomRow(room), preInvalid);
    expect(await rateCount("a", "reinvite_total")).toBeUndefined();
    // 原未发出邀请在收件箱解除忙碌后可立即补，其他人的初邀截止与尺寸/席位/边完全不变。
    await root.query("UPDATE type::record('native_group_inbox', user:f) SET entries = [], expires_at = time::now()-1s;").collect();
    const fEvidence = await roomEvidence(room, "f"), fBefore = await clock();
    const fResult = await reinvite(a, newRequest(room, ap, "f"));
    assertTtl(fResult, "f", fBefore, await clock());
    expect(outgoing(fResult, "f")).toMatchObject({ state: "pending", previously_rejected: false });
    samePrivate(await roomEvidence(room, "f"), fEvidence);
    expect(invite(await sync(f, false), room)).toBeUndefined();
    expect(invite(await sync(f), room)?.invite_generation).toBe(outgoing(fResult, "f").invite_generation);
    samePrivate((await rpc<{ signals: unknown[] }>(b, "poll", { room, proof: bp })).signals, signalBefore);

    // 原初次邀请过期后逐成员补邀，不延长房间或其他人的截止。
    await root.query("UPDATE native_group_room SET invite_until = time::now()-1s;").collect();
    const rejectedBefore = await roomRow(room);
    await expect(reinvite(a, newRequest(room, ap, "c"))).rejects.toThrow("group:rejection_ack_required");
    samePrivate(await roomRow(room), rejectedBefore);
    const rejectSlot = "type::record('native_group_command', [$auth.id, 'reject_v2'])";
    await c.query(`CREATE ${rejectSlot} SET op='reject_v2', input={ room: $room, proof: $proof, invite_generation: '' } RETURN NONE;`, { room, proof: hex() }).collect();
    expect((await c.query<[unknown]>(`SELECT VALUE receipt.value FROM ONLY ${rejectSlot};`).collect())[0]).toEqual({ status: "rejected", room, invite_generation: "" });
    const cEvidence = await roomEvidence(room, "c"), cBefore = await clock();
    const requests = [newRequest(room, ap, "c", "", true), newRequest(room, ap, "c", "", true)];
    const raced = await Promise.allSettled([reinvite(a, requests[0]!), reinvite(a2, requests[1]!)]);
    expect(raced.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const winner = raced.findIndex(r => r.status === "fulfilled");
    const won = (raced[winner] as PromiseFulfilledResult<View>).value;
    const generation1 = outgoing(won, "c").invite_generation;
    expect(/^[0-9a-f]{64}$/u.test(generation1)).toBe(true);
    assertTtl(won, "c", cBefore, await clock());
    expect(outgoing(won, "c")).toMatchObject({ state: "pending", previously_rejected: true });
    expect(outgoing(won, "e").state).toBe("expired"); expect(outgoing(won, "d").state).toBe("revoked");
    expect(outgoing(won, "f").invite_generation).toBe(outgoing(fResult, "f").invite_generation);
    samePrivate(await roomEvidence(room, "c"), cEvidence);
    expect(await root.query("SELECT VALUE expires_at > time::now() FROM ONLY type::record('native_group_command', [user:c,'reject_v2']);").collect()).toEqual([true]);
    const [staleReject] = await c.query<[unknown]>(`SELECT VALUE receipt FROM ONLY ${rejectSlot};`).collect();
    expect(staleReject == null || (Array.isArray(staleReject) && staleReject.length === 0)).toBe(true);
    await c.query(`DELETE ${rejectSlot} RETURN NONE;`).collect();
    const afterRace = await roomRow(room), inboxAfterRace = await inboxRow("c"), ratesAfterRace = await rateRows("a");
    const repeat = await reinvite(a2, requests[winner]!);
    expect(outgoing(repeat, "c")).toEqual(outgoing(won, "c")); expect(repeat.revision).toBe(won.revision);
    samePrivate(await roomRow(room), afterRace); samePrivate(await inboxRow("c"), inboxAfterRace); samePrivate(await rateRows("a"), ratesAfterRace);
    expect(await rateCount("a", "reinvite_target:c")).toBe(1); expect(await rateCount("a", "reinvite_total")).toBe(2);
    expect((await root.query<[number]>("RETURN array::len(array::filter((SELECT VALUE entries FROM ONLY type::record('native_group_inbox', user:c)), |$i| $i.room = $room));", { room }).collect())[0]).toBe(1);
    await expect(reinvite(a, newRequest(other.group.id, p2, "c"))).rejects.toThrow("group:rate_limited");
    samePrivate(await roomRow(room), afterRace);
    expect(await rateCount("a", "reinvite_target:c")).toBe(1);
    // 不支持新一代的旧页面看不到补邀，也不能同意、拒绝、撤回它。
    expect(invite(await sync(c, false), room)).toBeUndefined();
    const current = invite(await sync(c), room)!;
    expect(current.invite_generation).toBe(generation1); expect(current.group).toEqual(main.group);
    expect(Object.keys(current).sort()).toEqual(["expires_unix", "group", "invite_generation"]);
    expect(current).not.toHaveProperty("previously_rejected"); noPrivate(current);
    await expect(joinSeat(c, room, hex())).rejects.toThrow("group:conflict");
    await expect(joinSeat(c, room, hex(), "")).rejects.toThrow("group:conflict");
    await expect(rpc(c, "reject", { room, proof: hex() })).rejects.toThrow("group:conflict");
    await expect(rpc(c, "reject_v2", { room, proof: hex(), invite_generation: "" })).rejects.toThrow("group:conflict");
    await expect(rpc(a, "revoke", { room, proof: ap, recipient: "c" })).rejects.toThrow("group:conflict");
    await expect(rpc(a, "revoke_v2", { room, proof: ap, recipient: "c", invite_generation: "" })).rejects.toThrow("group:conflict");
    samePrivate(await roomRow(room), afterRace);

    const syncSlot = "type::record('native_group_command', [$auth.id, 'sync_v2'])";
    await c.query(`CREATE ${syncSlot} SET op='sync_v2', input={ members: [], groups: [] } RETURN NONE;`).collect();
    const [receipt] = await c.query<[Sync]>(`SELECT VALUE receipt.value FROM ONLY ${syncSlot};`).collect();
    expect(invite(receipt, room)?.invite_generation).toBe(generation1);
    expect(await rpc<{ status: string; room: string; invite_generation: string }>(c, "reject_v2", { room, proof: hex(), invite_generation: generation1 })).toEqual({ status: "rejected", room, invite_generation: generation1 });
    expect(await root.query("SELECT VALUE expires_at > time::now() FROM ONLY type::record('native_group_command', [user:c,'sync_v2']);").collect()).toEqual([true]);
    const [stale] = await c.query<[unknown]>(`SELECT VALUE receipt FROM ONLY ${syncSlot};`).collect();
    expect(stale == null || (Array.isArray(stale) && stale.length === 0)).toBe(true);
    await c.query(`DELETE ${syncSlot} RETURN NONE;`).collect();
    await expect(reinvite(a, newRequest(room, ap, "c", generation1, true))).rejects.toThrow("group:rate_limited");
    await expireSupplement(room, "c"); await expireCooldown("a", "c");
    await expect(reinvite(a, newRequest(room, ap, "c", generation1))).rejects.toThrow("group:rejection_ack_required");
    const renewedRequest = newRequest(room, ap, "c", generation1, true);
    const second = await reinvite(a, renewedRequest);
    const generation2 = outgoing(second, "c").invite_generation;
    expect(generation2 !== generation1).toBe(true);
    expect(outgoing(second, "c").previously_rejected).toBe(true);
    // 同样时间戳/同群名/名单不够：以真实旧收据内容、仅将显示截止对齐新邀请，仍因旧代次拒绝。
    const sameDeadlineOld = { ...receipt, invites: receipt.invites.filter(i => i.group.id === room).map(i => ({ ...i, expires_unix: outgoing(second, "c").invite_expires_unix })) };
    expect(await c.query("RETURN fn::group_control_receipt_visible($auth.id, 'sync_v2', $old);", { old: sameDeadlineOld }).collect()).toEqual([false]);
    await expect(reinvite(a, requests[winner]!)).rejects.toThrow("group:conflict");
    await expect(joinSeat(c, room, hex(), generation1)).rejects.toThrow("group:conflict");
    await expect(rpc(c, "reject_v2", { room, proof: hex(), invite_generation: generation1 })).rejects.toThrow("group:conflict");
    await expect(rpc(a, "revoke_v2", { room, proof: ap, recipient: "c", invite_generation: generation1 })).rejects.toThrow("group:conflict");
    const cp = hex(), accepted = await joinSeat(c, room, cp, generation2);
    expect(accepted.joined.map(m => m.member)).toEqual(["a", "b", "c"]);
    expect(accepted.joined.find(m => m.member === "b")?.epoch).toBe(originalEpoch);
    expect(accepted.outgoing).toBeUndefined(); noPrivate(accepted);
    const cEpoch = accepted.joined.find(m => m.member === "c")!.epoch;
    expect((await joinSeat(c, room, cp, generation2)).joined.find(m => m.member === "c")?.epoch).toBe(cEpoch);
    await expect(reinvite(a, newRequest(room, ap, "c", generation2, true))).rejects.toThrow("group:conflict");
    // 已加入过的失效席仍走127显式新proof+旧epoch，不可通过补邀改席。
    expect(await rpc<{ status: string }>(c, "leave", { room, proof: cp })).toEqual({ status: "left" });
    await expect(reinvite(a, newRequest(room, ap, "c", generation2, true))).rejects.toThrow("group:conflict");
    await expect(joinSeat(c, room, cp, undefined, cEpoch)).rejects.toThrow("group:conflict");
    const rejoined = await joinSeat(c, room, hex(), undefined, cEpoch);
    expect(rejoined.joined.find(m => m.member === "c")?.epoch).not.toBe(cEpoch);
    expect(rejoined.joined.find(m => m.member === "b")?.epoch).toBe(originalEpoch);
    // 撤回、过期、未发送分支独立；旧拒绝历史不泄漏且不会跨名单成员串写。
    const dResult = await reinvite(a, newRequest(room, ap, "d"));
    const dg = outgoing(dResult, "d").invite_generation;
    expect(outgoing(dResult, "d").previously_rejected).toBe(false);
    expect(outgoing(await rpc<View>(a, "revoke_v2", { room, proof: ap, recipient: "d", invite_generation: dg }), "d").state).toBe("revoked");
    await expect(joinSeat(d, room, hex(), dg)).rejects.toThrow("group:unavailable");
    // 跨不同群同时向同一目标发起：原房间各自CAS之外，共同持久限频只能允许一个。
    await expireCooldown("a", "d");
    const crossBefore = [await roomRow(other.group.id), await roomRow(third.group.id)];
    const cross = await Promise.allSettled([reinvite(a, newRequest(other.group.id, p2, "d")), reinvite(a2, newRequest(third.group.id, p3, "d"))]);
    expect(cross.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const crossWinner = cross.findIndex(r => r.status === "fulfilled");
    const crossLoserRoom = [other.group.id, third.group.id][1 - crossWinner]!;
    samePrivate(await roomRow(crossLoserRoom), crossBefore[1 - crossWinner]);
    expect(await rateCount("a", "reinvite_target:d")).toBe(2);
    const eResult = await reinvite(a, newRequest(room, ap, "e"));
    const eg = outgoing(eResult, "e").invite_generation;
    await expireSupplement(room, "e");
    await expect(joinSeat(e, room, hex(), eg)).rejects.toThrow("group:unavailable");
    expect(invite(await sync(e), room)).toBeUndefined();
    await expireCooldown("a", "c");
    // 第三次跨群补邀仍可合法；第四次在10分钟固定窗中拒绝，失败不消耗/不写入。
    await reinvite(a, newRequest(other.group.id, p2, "c"));
    expect(await rateCount("a", "reinvite_target:c")).toBe(3);
    await expireCooldown("a", "c");
    const thirdBefore = await roomRow(third.group.id), thirdInbox = await inboxRow("c"), totalBefore = await rateCount("a", "reinvite_total");
    await expect(reinvite(a, newRequest(third.group.id, p3, "c"))).rejects.toThrow("group:rate_limited");
    samePrivate(await roomRow(third.group.id), thirdBefore); samePrivate(await inboxRow("c"), thirdInbox);
    expect(await rateCount("a", "reinvite_target:c")).toBe(3); expect(await rateCount("a", "reinvite_total")).toBe(totalBefore);
    // 在另一个真实创建者的两个群中逐一发出12次；模拟跨120秒冷却，不缩短10分钟窗。
    const hp = hex(), hp2 = hex(), members = ["a", "b", "c", "d", "e", "f", "g"];
    const h1 = await create(h, "限频一", members, hp), h2 = await create(h, "限频二", members, hp2);
    for (const id of [h1.group.id, h2.group.id]) await root.query("UPDATE type::record('native_group_room', $room) SET invite_until = time::now()-1s;", { room: id }).collect();
    for (const target of members) await reinvite(h, newRequest(h1.group.id, hp, target));
    for (const target of members.slice(0, 5)) { await expireCooldown("h", target); await reinvite(h, newRequest(h2.group.id, hp2, target)); }
    expect(await rateCount("h", "reinvite_total")).toBe(12);
    await expireCooldown("h", "f");
    const hBefore = await roomRow(h2.group.id), hInbox = await inboxRow("f");
    await expect(reinvite(h, newRequest(h2.group.id, hp2, "f"))).rejects.toThrow("group:rate_limited");
    samePrivate(await roomRow(h2.group.id), hBefore); samePrivate(await inboxRow("f"), hInbox);
    expect(await rateCount("h", "reinvite_total")).toBe(12); expect(await rateCount("h", "reinvite_target:f")).toBe(1);

    // 独立数据库相同用户名仍隔离；新工作区模板直接到128也无任何旧群泄漏。
    const rootB = await setup(scopeB, 128), aB = await member(scopeB, "a"), cB = await member(scopeB, "c");
    expect(await aB.query("RETURN fn::group_control_reinvite_capability();").collect()).toEqual(["group_control_reinvite_v1"]);
    expect((await sync(cB)).invites).toEqual([]);
    await expect(reinvite(aB, newRequest(room, ap, "c", generation2, true))).rejects.toThrow("group:unavailable");
    await expect(joinSeat(cB, room, hex(), generation2)).rejects.toThrow("group:unavailable");
    expect(await rootB.query("SELECT VALUE id FROM native_group_room; SELECT VALUE id FROM native_group_inbox; SELECT VALUE id FROM native_group_rate WHERE record::id(id)[1] = 'reinvite_total';").collect()).toEqual([[], [], []]);
    // 真初邀逻辑和v1 shape在128新数据库仍原样，v2仅额外返回初始空代次。
    const [bB, dB, eB] = await Promise.all([member(scopeB, "b"), member(scopeB, "d"), member(scopeB, "e")]);
    const proofB = hex(), fresh = await create(aB, "独立新群", ["b", "c", "d", "e"], proofB);
    expect(Object.keys(invite(await sync(cB, false), fresh.group.id)!).sort()).toEqual(["expires_unix", "group"]);
    expect(invite(await sync(cB), fresh.group.id)?.invite_generation).toBe("");
    expect((await joinSeat(cB, fresh.group.id, hex())).joined.map(m => m.member)).toEqual(["a", "c"]);
    expect((await joinSeat(bB, fresh.group.id, hex(), "")).joined.map(m => m.member)).toEqual(["a", "b", "c"]);
    expect(await rpc<{ status: string }>(dB, "reject", { room: fresh.group.id, proof: hex() })).toEqual({ status: "rejected" });
    const oldSyncSlot = "type::record('native_group_command', [$auth.id, 'sync'])";
    await eB.query(`CREATE ${oldSyncSlot} SET op='sync', input={members:[],groups:[]} RETURN NONE;`).collect();
    const [initialReceipt] = await eB.query<[Sync]>(`SELECT VALUE receipt.value FROM ONLY ${oldSyncSlot};`).collect();
    expect(Object.keys(invite(initialReceipt, fresh.group.id)!).sort()).toEqual(["expires_unix", "group"]);
    expect(outgoing(await rpc<View>(aB, "revoke", { room: fresh.group.id, proof: proofB, recipient: "e" }), "e").state).toBe("revoked");
    await rootB.query("UPDATE type::record('native_group_room', $room) SET invite_until=time::now()-1s;", { room: fresh.group.id }).collect();
    const bSupplement = await reinvite(aB, newRequest(fresh.group.id, proofB, "e"));
    expect(/^[0-9a-f]{64}$/u.test(outgoing(bSupplement, "e").invite_generation)).toBe(true);
    expect(await rootB.query("SELECT VALUE expires_at > time::now() FROM ONLY type::record('native_group_command', [user:e,'sync']);").collect()).toEqual([true]);
    const [oldInitial] = await eB.query<[unknown]>(`SELECT VALUE receipt FROM ONLY ${oldSyncSlot};`).collect();
    expect(oldInitial == null || (Array.isArray(oldInitial) && oldInitial.length === 0)).toBe(true);
    await eB.query(`DELETE ${oldSyncSlot} RETURN NONE;`).collect();
    expect(invite(await sync(eB, false), fresh.group.id)).toBeUndefined();
    expect(invite(await sync(eB), fresh.group.id)?.invite_generation).toBe(outgoing(bSupplement, "e").invite_generation);

    // 原名单中后来停用的真人也不能 receive 新邀，不移除原名单或已有席位。
    await root.query("UPDATE user:g SET disabled_at=time::now();").collect();
    const disabledBefore = await roomRow(room);
    await expect(reinvite(a, newRequest(room, ap, "g"))).rejects.toThrow("group:unavailable");
    samePrivate(await roomRow(room), disabledBefore);

    const immutable = await roomRow(room), immutableInbox = await inboxRow("d"), immutableRate = await rateRows("a");
    await root.query("UPDATE workspace_write_state:current SET hosted=true, writable_until=time::now()-1s;").collect();
    await expect(a.query("RETURN fn::group_control_reinvite_capability();").collect()).rejects.toThrow("group:read_only");
    for (const op of ["sync_v2", "reinvite", "join_v2", "reject_v2", "revoke_v2", "sync", "join"]) await expect(rpc(a, op, {})).rejects.toThrow("group:read_only");
    samePrivate(await roomRow(room), immutable); samePrivate(await inboxRow("d"), immutableInbox); samePrivate(await rateRows("a"), immutableRate);
    // 现有127短期清扫在只读下仍可由维护执行，不能复活已经失效的房间/邀请。
    await root.query("UPDATE type::record('native_group_room', $room) SET expires_at=time::now()-1s; UPDATE native_group_rate SET expires_at=time::now()-1s;", { room: third.group.id }).collect();
    await root.query("RETURN fn::group_control_gc();").collect();
    const [gone] = await root.query<[unknown]>("SELECT VALUE id FROM ONLY type::record('native_group_room', $room);", { room: third.group.id }).collect();
    expect(gone == null || (Array.isArray(gone) && gone.length === 0)).toBe(true);
    expect(await rateCount("a", "reinvite_target:c")).toBeUndefined();
    samePrivate(await roomRow(room), immutable);
    await root.query("UPDATE workspace_write_state:current SET hosted=false;").collect();
    await expect(reinvite(a, newRequest(third.group.id, p3, "c"))).rejects.toThrow("group:unavailable");
    console.info("GROUP_REINVITE_FORK_WITNESS", JSON.stringify({ migrations: [127, 128], v1Shape: true, sameRoom: true, exactTtlSeconds: 120,
      pendingNotReset: true, concurrentSuccessful: 1, inboxActive: 1, duplicateNoChange: true, staleGenerationRejected: true, staleReceiptsHidden: true, legacyReceiptInvalidated: true, initialV1AndV2: true,
      previousRejectionCreatorOnly: true, explicitAcknowledgement: true, unavailableRetry: true, revokedRetry: true, expiredRetry: true,
      acceptedAndEdgesUnchanged: true, sameTargetWindow: 3, creatorWindow: 12, crossRoomCooldown: true, crossRoomConcurrentSuccessful: 1, crossWorkspace: true,
      readOnly: true, disabledRosterTarget: true, oldCapability: true, noNewTables: true, shortLivedGc: true }));
  } finally {
    await fork.close(); await Promise.allSettled(clients.map(client => client.close()));
    jwks.stop(true); await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
