// 真公司 fork / 独立临时工作区，真实 participant RECORD JWT；绝无真实用户、会议或外部网络。
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { createNativeMeetingBatchRunner, createNativeMeetingDataProbeRunner, sweepNativeMeetingWorkspaces } from "./native-meeting-gc";
import { ensureSystemSchema } from "./system-schema";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const hex = () => randomBytes(32).toString("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sdp = (type: "offer" | "answer") => JSON.stringify({
  type, sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:fixture\r\na=ice-pwd:fixture\r\n",
});
type GroupMeta = { id: string; name: string; creator: string; roster: string[] };
type View = {
  group: GroupMeta; revision: number; own_state: string;
  joined: { member: string; epoch: string; lease_expires_unix: number }[];
  outgoing?: { member: string; state: string }[];
};
type Sync = {
  workspace: string;
  presence: { member: string; online: boolean }[];
  invites: { group: GroupMeta; expires_unix: number }[];
  groups: (View | { id: string; status: "unavailable" })[];
  server_unix: number;
};
type Signal = { room: string; sender: string; recipient: string; sender_epoch: string; recipient_epoch: string; attempt: number; wire_id: string; nonce: string; offer?: string; answer?: string };
type Poll = { group: View; signals: Signal[] };

async function rpc<T>(db: Surreal, op: string, input: Record<string, unknown> = {}): Promise<T> {
  const [value] = await db.query<[T]>("RETURN fn::group_control_call($op, $input);", { op, input }).collect();
  return value;
}
const sync = (db: Surreal, members: string[] = [], groups: { room: string; proof: string }[] = []) => rpc<Sync>(db, "sync", { members, groups });
const create = (db: Surreal, name: string, members: string[], proof: string, nonce = hex()) => rpc<View>(db, "create", { name, members, proof, nonce });
const enter = (db: Surreal, room: string, proof: string, previous_epoch = "") => rpc<View>(db, "join", { room, proof, previous_epoch });
const epoch = (v: View, key: string) => v.joined.find(m => m.member === key)?.epoch;
const status = (v: View, key: string) => v.outgoing?.find(m => m.member === key)?.state;
const noProofs = (v: unknown) => expect(JSON.stringify(v)).not.toMatch(/proof_hash|proof|ice-pwd.*(presence|invites)/u);

localTest("127 群控制：真实成员、短租约、独立群及同意、撤回、代次、清扫；126/127共存", async () => {
  const binary = process.env.SURREAL_BINARY;
  if (!binary) throw new Error("company fork binary required");
  const directory = await mkdtemp(join(tmpdir(), "ck-native-group-"));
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
    const migration = scripts.find(m => m.name === "127-native-group-control.surql");
    expect(migration?.version).toBe(127);
    if (!migration) throw new Error("migration missing");
    const scopeA = { namespace: "main", database: "group_fixture_a" };
    const scopeB = { namespace: "main", database: "group_fixture_b" };
    async function setup(scope: typeof scopeA, version: number) {
      const root = await fork.connect(scope);
      const query = (sql: string, params?: Record<string, unknown>) => root.query(sql, params).collect();
      for (const m of scripts.filter(m => m.version <= version)) {
        await query(await materializeWorkspaceMigrationSql({ query }, m));
      }
      await query("UPSERT workspace_write_state:current SET hosted = false;");
      await query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version });
      for (const key of ["a", "b", "c", "d", "e", "f", "g", "h", "disabled"]) {
        await query("CREATE type::record('user', $key) SET email = $email, subject = $key, kind = 'human', is_admin = false;", { key, email: `${key}@example.test` });
      }
      await query("UPDATE user:disabled SET disabled_at = time::now();");
      return root;
    }
    async function member(scope: typeof scopeA, key: string, access: "participant" | "admin" = "participant") {
      const client = new Surreal();
      clients.push(client);
      await client.connect(fork.url, { ...scope, reconnect: false });
      const token = await new SignJWT({ ns: scope.namespace, db: scope.database, ac: access, RL: [access === "admin" ? "Owner" : "Editor"], email: `${key}@example.test` })
        .setSubject(key).setIssuer(issuer).setExpirationTime("5m").setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      await client.authenticate(token);
      return client;
    }
    const root = await setup(scopeA, 126);
    const a = await member(scopeA, "a");
    // 用实际生产调度器生成的SQL，由同一个真实隔离fork执行。HTTP边界另有单测。
    const runnerQuery: typeof fetch = async (_url, request) => {
      const rows = await root.query(String(request?.body)).collect();
      return Response.json(rows.map(result => ({ status: "OK", result })));
    };
    const probe = createNativeMeetingDataProbeRunner(fork.url, () => "isolated-fixture", runnerQuery);
    const batch = createNativeMeetingBatchRunner(fork.url, () => "isolated-fixture", runnerQuery);
    expect(await probe(scopeA.namespace, scopeA.database)).toEqual({ meeting: false, group: false });
    expect(await batch(scopeA.namespace, scopeA.database, undefined, { meeting: false, group: true })).toBe(false);
    // 未部署127时真正没有新能力；旧会议能力和既有定义保留。
    await expect(a.query("RETURN fn::group_control_capability();").collect()).rejects.toThrow();
    expect(await a.query("RETURN fn::meeting_capability();").collect()).toEqual(["meeting_v1"]);
    type DbInfo = { tables: Record<string, string>; functions: Record<string, string> };
    const [before] = await root.query<[DbInfo]>("INFO FOR DB;").collect();
    expect(typeof before.tables.native_signal).toBe("string");
    expect(typeof before.tables.native_meeting_room).toBe("string");
    await root.query(migration.sql).collect();
    await root.query("UPSERT schema_version:current CONTENT { version: 127, applied_at: time::now() };").collect();
    const [after] = await root.query<[DbInfo]>("INFO FOR DB;").collect();
    expect(after.tables.native_signal).toBe(before.tables.native_signal);
    expect(after.tables.native_meeting_room).toBe(before.tables.native_meeting_room);
    const oldRenewKey = Object.keys(before.functions).find(k => k === "meeting_renew" || k === "fn::meeting_renew");
    expect(oldRenewKey).toBeDefined();
    expect(typeof before.functions[oldRenewKey!]).toBe("string");
    expect(after.functions[oldRenewKey!]).toBe(before.functions[oldRenewKey!]);
    expect(await a.query("RETURN fn::meeting_capability();").collect()).toEqual(["meeting_v1"]);
    expect(await a.query("RETURN fn::group_control_capability();").collect()).toEqual(["group_control_v1"]);
    // 新建工作区从模板即具备127；相同实名夹具在另一个数据库仍是独立状态。
    const rootB = await setup(scopeB, 127);
    await root.query("UPDATE user:f SET is_admin = true;").collect();
    const [b, c, d, e, otherB, aSecond, owner] = await Promise.all([
      member(scopeA, "b"), member(scopeA, "c"), member(scopeA, "d"), member(scopeA, "e"),
      member(scopeB, "b"), member(scopeA, "a"), member(scopeA, "f", "admin"),
    ]);
    await expect(owner.query("RETURN fn::group_control_capability();").collect()).rejects.toThrow("group:denied");
    expect((await sync(a, ["a", "b", "disabled", "missing"])).presence).toEqual([
      { member: "a", online: true }, { member: "b", online: false },
    ]);
    // 正式同身份第二连接，不另写设备或活动信息。
    await sync(aSecond, ["a"]);
    expect(await probe(scopeA.namespace, scopeA.database)).toEqual({ meeting: false, group: true });
    const [firstPresence] = await root.query<[unknown[]]>("SELECT expires_at FROM native_group_online;").collect();
    expect(firstPresence).toHaveLength(1);
    await sync(aSecond, ["a"]);
    expect((await root.query<[unknown[]]>("SELECT expires_at FROM native_group_online;").collect())[0]).toEqual(firstPresence);
    expect((await sync(b, ["a", "b"])).presence).toEqual([{ member: "a", online: true }, { member: "b", online: true }]);
    expect((await sync(otherB, ["a", "b"])).presence).toEqual([{ member: "a", online: false }, { member: "b", online: true }]);
    // 真实服务端时间边界，夹具只移动自己的合成过期字段，不修改生产常量。
    await root.query("UPDATE native_group_online SET expires_at = time::now() - 1s WHERE expires_at > time::now();").collect();
    expect((await sync(a, ["b"])).presence).toEqual([{ member: "b", online: false }]);

    const ap = hex(), bp = hex(), nonce = hex();
    const made = await create(a, "  合成小组  ", ["b", "c", "d"], ap, nonce);
    const room = made.group.id;
    expect(made.group).toEqual({ id: room, name: "合成小组", creator: "a", roster: ["a", "b", "c", "d"] });
    expect(made.joined.map(m => m.member)).toEqual(["a"]);
    expect(made.outgoing?.map(m => m.state)).toEqual(["pending", "pending", "pending"]);
    expect((await create(a, "合成小组", ["d", "c", "b"], ap, nonce)).group.id).toBe(room);
    noProofs(made);
    const invitation = (await sync(b)).invites;
    expect(invitation.map(i => i.group.id)).toEqual([room]);
    expect(Object.keys(invitation[0]!).sort()).toEqual(["expires_unix", "group"]);
    expect((await sync(c)).invites.map(i => i.group.id)).toEqual([room]);
    expect((await sync(d)).invites.map(i => i.group.id)).toEqual([room]);
    expect((await sync(e)).invites).toEqual([]);
    expect(await b.query("SELECT VALUE id FROM native_group_room; SELECT VALUE id FROM native_group_inbox;").collect()).toEqual([[], []]);
    // 本人可通过窄操作接受，不能直接写私表或调用维护函数。
    await b.query("UPDATE type::record('native_group_room', $room) SET name = 'not a group operation';", { room }).collect().catch(() => undefined);
    expect(await root.query("SELECT VALUE name FROM ONLY type::record('native_group_room', $room);", { room }).collect()).toEqual(["合成小组"]);
    await expect(b.query("RETURN fn::group_control_gc();").collect()).rejects.toThrow();
    await expect(b.query("RETURN fn::group_control_rate($auth.id, 'sync', 6, 30s);").collect()).rejects.toThrow();
    expect(await b.query("RETURN fn::group_control_receipt_visible($auth.id, 'sync', $receipt_input);", { receipt_input: { presence: Array.from({ length: 101 }, () => ({ member: "a", online: true })), invites: [], groups: [] } }).collect()).toEqual([false]);
    expect((await sync(otherB, [], [{ room, proof: hex() }])).groups).toEqual([{ id: room, status: "unavailable" }]);
    expect(await rpc(c, "reject", { room, proof: hex() })).toEqual({ status: "rejected" });
    expect(status(await rpc<View>(a, "revoke", { room, proof: ap, recipient: "d" }), "d")).toBe("revoked");
    expect((await sync(d)).invites).toEqual([]);
    await expect(enter(d, room, hex())).rejects.toThrow("group:unavailable");
    // 收到群邀请不代表确认。本人尚未点击加入时，不能从该群取得连接信令。
    await expect(rpc(b, "poll", { room, proof: bp })).rejects.toThrow("group:unavailable");
    const bView = await enter(b, room, bp);
    expect(bView.joined.map(m => m.member)).toEqual(["a", "b"]);
    expect(bView.outgoing).toBeUndefined();
    noProofs(bView);
    expect(epoch(await enter(b, room, bp), "b")).toBe(epoch(bView, "b"));
    expect(epoch(bView, "a")).toBe(epoch(made, "a"));
    // 无关邀请的拒绝/无法连接不影响已同意两端的合法协商。
    const ae = epoch(bView, "a")!, be = epoch(bView, "b")!;
    const offer = sdp("offer"), answer = sdp("answer"), nonce1 = hex(), nonce2 = hex();
    const mediaFixture = offer.replace("m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "m=audio 9 UDP/TLS/RTP/SAVPF 111");
    await expect(rpc(a, "offer", { room, proof: ap, peer_epoch: be, attempt: 1, nonce: hex(), route: "direct", sdp: mediaFixture, hash: hash(mediaFixture) })).rejects.toThrow("group:denied");
    await rpc(a, "offer", { room, proof: ap, peer_epoch: be, attempt: 1, nonce: nonce1, route: "direct", sdp: offer, hash: hash(offer) });
    let incoming = (await rpc<Poll>(b, "poll", { room, proof: bp })).signals;
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ room, sender: "a", recipient: "b", sender_epoch: ae, recipient_epoch: be, offer, attempt: 1 });
    await rpc(a, "offer", { room, proof: ap, peer_epoch: be, attempt: 2, nonce: nonce2, route: "relay", sdp: offer, hash: hash(offer) });
    await expect(rpc(b, "answer", { room, proof: bp, peer_epoch: ae, attempt: 1, nonce: nonce1, offer_hash: hash(offer), sdp: answer, hash: hash(answer) })).rejects.toThrow("group:conflict");
    incoming = (await rpc<Poll>(b, "poll", { room, proof: bp })).signals;
    expect(incoming.map(s => s.attempt)).toEqual([2]);
    await rpc(b, "answer", { room, proof: bp, peer_epoch: ae, attempt: 2, nonce: nonce2, offer_hash: hash(offer), sdp: answer, hash: hash(answer) });
    const received = (await rpc<Poll>(a, "poll", { room, proof: ap })).signals;
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ room, attempt: 2, answer, sender_epoch: ae, recipient_epoch: be });
    expect(await root.query("SELECT VALUE id FROM native_signal;").collect()).toEqual([[]]);
    // 仅信令数据 TTL，到期清除后原轮次水位仍在。
    await root.query("UPDATE native_group_payload SET expires_at = time::now() - 1s; RETURN fn::group_control_gc();").collect();
    expect((await rpc<Poll>(a, "poll", { room, proof: ap })).signals).toEqual([]);
    await expect(rpc(a, "offer", { room, proof: ap, peer_epoch: be, attempt: 2, nonce: nonce2, route: "relay", sdp: offer, hash: hash(offer) })).rejects.toThrow("group:conflict");

    // 真实续租使用的是本机同一代次，其他离线的群不阻塞。
    await root.query(`UPDATE type::record('native_group_room', $room) SET members = array::map(members, |$m| IF $m.member = user:b {
      { member: $m.member, state: $m.state, epoch: $m.epoch, proof_hash: $m.proof_hash, lease: time::now() + 10s };
    } ELSE { $m; });`, { room }).collect();
    const [renewed, concurrentGc] = await Promise.all([
      sync(b, [], [{ room, proof: bp }, { room: hex(), proof: hex() }]),
      batch(scopeA.namespace, scopeA.database, undefined, { meeting: false, group: true }),
    ]);
    expect(concurrentGc).toBe(false);
    const joined = renewed.groups[0] as View;
    expect(epoch(joined, "b")).toBe(be);
    const remaining = joined.joined.find(m => m.member === "b")!.lease_expires_unix - renewed.server_unix;
    expect(remaining).toBeGreaterThanOrEqual(59);
    expect(remaining).toBeLessThanOrEqual(60);
    expect(renewed.groups[1]).toMatchObject({ status: "unavailable" });
    for (const view of [joined, received, invitation]) noProofs(view);

    // 新一轮显式加入：原代次、旧 SDP 与原 proof 均不能恢复；其他席位仍存在。
    expect(await rpc(b, "leave", { room, proof: bp })).toEqual({ status: "left" });
    await expect(enter(b, room, bp, be)).rejects.toThrow("group:conflict");
    const bp2 = hex();
    const replaced = await enter(b, room, bp2, be);
    expect(epoch(replaced, "b")).not.toBe(be);
    expect(epoch(replaced, "a")).toBe(ae);
    expect((await rpc<Poll>(b, "poll", { room, proof: bp2 })).signals).toEqual([]);

    // 同名单不同名字是独立群；并发接受和撤回只能有一个终态。
    const raceProof = hex();
    const race = await create(a, "合成小组", ["b", "c", "d"], raceProof);
    expect(race.group.id).not.toBe(room);
    expect(race.group.name).toBe(made.group.name);
    expect(race.group.roster).toEqual(made.group.roster);
    const raced = await Promise.allSettled([
      enter(b, race.group.id, hex()),
      rpc<View>(a, "revoke", { room: race.group.id, proof: raceProof, recipient: "b" }),
    ]);
    expect(raced.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const raceState = (await root.query<[string]>("RETURN array::find((SELECT VALUE members FROM ONLY type::record('native_group_room', $room)), |$m| $m.member = user:b).state;", { room: race.group.id }).collect())[0];
    expect(raceState).toBe(raced[0]!.status === "fulfilled" ? "accepted" : "revoked");
    // 实际窄命令槽生成的同意前回执，撤回后即使其2秒期限未到也不可再读。
    const receiptSlot = "type::record('native_group_command', [$auth.id, 'sync'])";
    await d.query(`CREATE ${receiptSlot} SET op = 'sync', input = { members: [], groups: [] } RETURN NONE;`).collect();
    const [oldInvites] = await d.query<[Sync["invites"]]>(`SELECT VALUE receipt.value.invites FROM ONLY ${receiptSlot};`).collect();
    expect(oldInvites.map(i => i.group.id)).toEqual([race.group.id]);
    await rpc(a, "revoke", { room: race.group.id, proof: raceProof, recipient: "d" });
    expect(await root.query("SELECT VALUE expires_at > time::now() FROM ONLY type::record('native_group_command', [user:d, 'sync']);").collect()).toEqual([true]);
    const [stale] = await d.query<[unknown]>(`SELECT VALUE receipt FROM ONLY ${receiptSlot};`).collect();
    expect(stale == null || (Array.isArray(stale) && stale.length === 0)).toBe(true);
    await d.query(`DELETE ${receiptSlot} RETURN NONE;`).collect();
    await root.query("UPDATE type::record('native_group_room', $room) SET invite_until = time::now() - 1s;", { room: race.group.id }).collect();
    expect((await sync(c)).invites).toEqual([]);
    await expect(enter(c, race.group.id, hex())).rejects.toThrow("group:unavailable");

    // 127之后实际普通私聊仍须本人接受，旧069/125/126房间、续租及关页绑定仍能用。
    const oldId = hex(), oldNonce = hex(), oldGeneration = hex();
    await a.query(`CREATE type::record('native_signal', $id) SET workspace=session::db(), sender=user:a, recipient=user:b,
      nonce=$nonce, generation=$generation, offer=$offer, offer_hash=$hash, status='pending';`, { id: oldId, nonce: oldNonce, generation: oldGeneration, offer, hash: hash(offer) }).collect();
    expect(await b.query("SELECT VALUE status FROM ONLY type::record('native_signal', $id);", { id: oldId }).collect()).toEqual(["pending"]);
    await b.query("UPDATE type::record('native_signal', $id) SET status='accepted';", { id: oldId }).collect();
    await b.query("UPDATE type::record('native_signal', $id) SET status='answered', answer=$answer;", { id: oldId, answer }).collect();
    expect(await a.query("SELECT VALUE status FROM ONLY type::record('native_signal', $id);", { id: oldId }).collect()).toEqual(["answered"]);
    const legacyJoin = hex(), legacyPeerJoin = hex(), page = hex();
    const [legacy] = await a.query<[{ room: { id: string; code: string } }]>("RETURN fn::meeting_create($join);", { join: legacyJoin }).collect();
    await a.query("RETURN fn::meeting_invite($room, ['b']);", { room: legacy.room.id }).collect();
    await b.query("RETURN fn::meeting_join($code, $join);", { code: legacy.room.code, join: legacyPeerJoin }).collect();
    expect(await b.query("RETURN fn::meeting_call('page', { room: $room, join_id: $join, page: $page, action: 'bind', previous: '' });", { room: legacy.room.id, join: legacyPeerJoin, page }).collect()).toEqual([true]);
    const [legacyState] = await b.query<[{ members: { join_id: string }[] }]>("RETURN fn::meeting_renew($room, $join);", { room: legacy.room.id, join: legacyPeerJoin }).collect();
    expect(legacyState.members.map(m => m.join_id).sort()).toEqual([legacyJoin, legacyPeerJoin].sort());

    // 只读状态不得延长任何127记录，也不能通过维护恢复业务写。
    // 127过期元数据则必须在只读期间物理删；旧过期会议和当前未过期群保留。
    await root.query("UPDATE type::record('native_group_room', $room) SET expires_at = time::now() - 1s; UPDATE native_group_online SET expires_at = time::now() - 1s WHERE id = type::record('native_group_online', user:e);", { room: race.group.id }).collect();
    await root.query("UPDATE type::record('native_meeting_room', $room) SET purge_at = time::now() - 1s;", { room: legacy.room.id }).collect();
    await root.query("UPDATE workspace_write_state:current SET hosted = true, writable_until = time::now() - 1s;").collect();
    for (const op of ["sync", "create", "join", "reject", "revoke", "leave", "offer", "answer", "poll"]) {
      await expect(rpc(e, op, {})).rejects.toThrow("group:read_only");
    }
    expect(await probe(scopeA.namespace, scopeA.database, undefined, false)).toEqual({ meeting: false, group: true });
    expect(await batch(scopeA.namespace, scopeA.database, undefined, { meeting: false, group: true })).toBe(false);
    expect((await root.query<[string[]]>("SELECT VALUE record::id(id) FROM native_group_room;").collect())[0]).toEqual([room]);
    expect(await root.query("SELECT VALUE id FROM native_group_online WHERE id = type::record('native_group_online', user:e);").collect()).toEqual([[]]);
    expect(await root.query("SELECT VALUE record::id(id) FROM native_meeting_room;").collect()).toEqual([[legacy.room.id]]);
    await expect(sync(e)).rejects.toThrow("group:read_only");
    await root.query("UPDATE workspace_write_state:current SET hosted = false;").collect();
    await root.query("UPDATE user:e SET disabled_at = time::now();").collect();
    await expect(sync(e)).rejects.toThrow("group:denied");

    // 到期逻辑与有界清理只处理短期记录，活跃组与另库不受影响。
    expect(await root.query("RETURN fn::group_control_has_data();").collect()).toEqual([true]);
    expect(await batch(scopeA.namespace, scopeA.database, undefined, { meeting: false, group: true })).toBe(false);
    expect((await root.query<[string[]]>("SELECT VALUE record::id(id) FROM native_group_room;").collect())[0]).toEqual([room]);
    expect(await rootB.query("SELECT VALUE id FROM native_group_room;").collect()).toEqual([[]]);
    // 真实边界：同一工作区 3、8 人；拒绝2、9人及把本人重复计入。
    const minimum = await create(otherB, "三人", ["a", "c"], hex());
    const maximum = await create(otherB, "八人", ["a", "c", "d", "e", "f", "g", "h"], hex());
    expect(minimum.group.roster).toHaveLength(3);
    expect(maximum.group.roster).toHaveLength(8);
    await expect(create(otherB, "两人", ["a"], hex())).rejects.toThrow("group:denied");
    await expect(create(otherB, "九人", ["a", "c", "d", "e", "f", "g", "h", "disabled"], hex())).rejects.toThrow("group:denied");
    await expect(create(otherB, "重复成员", ["a", "b"], hex())).rejects.toThrow("group:denied");
    await rpc(b, "leave", { room, proof: bp2 });
    await rpc(a, "leave", { room, proof: ap });
    expect(await root.query("RETURN fn::group_control_gc();").collect()).toEqual([false]);
    expect(await root.query("SELECT VALUE id FROM native_group_room;").collect()).toEqual([[]]);

    // 同一独立真实fork执行正式系统迁移与现有托管状态函数，验证目录三结果及真实调度。
    // A可写且存在之前保留的过期旧会议；B为已到期只读且有未过期群，不应调用旧会议清理。
    const system = await fork.connect({ namespace: scopeA.namespace, database: "_system" });
    await ensureSystemSchema(system, { namespace: scopeA.namespace });
    await system.query(`
      CREATE workspace:group_a SET slug='group-fixture-a', db_name=$a, name='Synthetic A', status='active', owner_subject='fixture-a';
      CREATE workspace:group_b SET slug='group-fixture-b', db_name=$b, name='Synthetic B', status='active', owner_subject='fixture-b';
      CREATE billing_account:group_fixture SET account_key='group-fixture', name='Fixture', kind='team', status='active';
      CREATE quota_subscription:group_fixture SET billing_account=billing_account:group_fixture, source='contract', status='active', revision=1, correlation_id='fixture';
      CREATE quota_subscription_item:group_fixture SET workspace=workspace:group_b, subscription=quota_subscription:group_fixture,
        status='active', plan_revision=quota_plan_revision:max_v4, product_plan_revision=product_plan_revision:hosted_team_v1,
        effective_from=time::now()-3d, effective_until=time::now()-1h, revision=1, correlation_id='fixture';
      RETURN fn::hosted_workspace_write_state(workspace:group_a).read_only;
      RETURN fn::hosted_workspace_write_state(workspace:group_b).read_only;
    `, { a: scopeA.database, b: scopeB.database }).collect();
    expect(await system.query("RETURN fn::hosted_workspace_write_state(workspace:group_a).read_only; RETURN fn::hosted_workspace_write_state(workspace:group_b).read_only;").collect()).toEqual([false, true]);
    await rootB.query("UPDATE workspace_write_state:current SET hosted=true, writable_until=time::now()-1s;").collect();
    const runnerQueryB: typeof fetch = async (_url, request) => {
      const rows = await rootB.query(String(request?.body)).collect();
      return Response.json(rows.map(result => ({ status: "OK", result })));
    };
    const probeB = createNativeMeetingDataProbeRunner(fork.url, () => "isolated-fixture", runnerQueryB);
    const batchB = createNativeMeetingBatchRunner(fork.url, () => "isolated-fixture", runnerQueryB);
    const called: { database: string; meeting: boolean; group: boolean }[] = [];
    const errors: string[] = [];
    let catalogSnapshot: unknown[] = [];
    await sweepNativeMeetingWorkspaces({
      use: scope => system.use(scope),
      async query(sql) {
        const rows = await system.query(sql).collect();
        catalogSnapshot = rows;
        return rows;
      },
    }, scopeA.namespace, async (namespace, database, signal, data) => {
      if (!data || ![scopeA.database, scopeB.database].includes(database)) throw new Error("unexpected sweep target");
      called.push({ database, ...data });
      return (database === scopeA.database ? batch : batchB)(namespace, database, signal, data);
    }, name => errors.push(name), () => true, (namespace, database, signal, allowMeeting) =>
      (database === scopeA.database ? probe : probeB)(namespace, database, signal, allowMeeting));
    expect(catalogSnapshot).toHaveLength(3);
    expect(catalogSnapshot[0]).toEqual([scopeA.database]); // 旧字符串列表契约
    expect(catalogSnapshot[1]).toContain(scopeA.database);
    expect(catalogSnapshot[1]).toContain(scopeB.database);
    expect(catalogSnapshot[2]).toHaveLength(2);
    expect(catalogSnapshot[2]).toContainEqual({ db_name: scopeA.database, read_only: false });
    expect(catalogSnapshot[2]).toContainEqual({ db_name: scopeB.database, read_only: true });
    expect(called).toEqual([
      { database: scopeA.database, meeting: true, group: true },
      { database: scopeB.database, meeting: false, group: true },
    ]);
    expect(errors).toEqual([]);
    expect(await root.query("SELECT VALUE id FROM native_meeting_room;").collect()).toEqual([[]]);
    expect((await rootB.query<[string[]]>("SELECT VALUE record::id(id) FROM native_group_room;").collect())[0].sort()).toEqual([minimum.group.id, maximum.group.id].sort());
    await expect(sync(otherB)).rejects.toThrow("group:read_only");
    console.info("GROUP_CONTROL_FORK_WITNESS", JSON.stringify({
      migrations: [126, 127], scopedPresence: true, ttl: true, groups: 2, nominalLimits: [3, 8], consent: true, remainingJoined: 2,
      raceSingleTransition: true, distinctEpoch: true, staleAnswerRejected: true, readOnly: true, disabled: true,
      expiredRoomsRemoved: true, readOnlyControlGc: true, legacyDefinitionsUnchanged: true, legacyPrivateAndMeeting: true, realCatalogResults: 3, actualSweepBranches: 2,
    }));
  } finally {
    await fork.close();
    await Promise.allSettled(clients.map(client => client.close()));
    jwks.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
