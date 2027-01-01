// Company-fork regression, only in the existing isolated CI memory database.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];
afterEach(async () => { await Promise.allSettled(opened.splice(0).map(db => db.close())); });

type Snapshot = {
  room: { id: string; code: string; version: number };
  workspace: string; local_join: string;
  members: { join_id: string; member: string; lease_expires_unix: number }[];
  server_unix: number;
  recovery_epochs?: { join_id: string; epoch: number }[];
};
const hex = () => randomBytes(32).toString("hex");
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const sdp = (type: "offer" | "answer") => JSON.stringify({ type,
  sdp: "v=0\r\nm=audio 9 X 111\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:fixture\r\na=ice-pwd:fixture\r\n" });
async function rpc<T = unknown>(db: Surreal, op: string, ...args: unknown[]): Promise<T> {
  const bindings = Object.fromEntries(args.map((value, i) => [`arg${i}`, value]));
  const [result] = await db.query<[T]>(`RETURN fn::meeting_${op}(${Object.keys(bindings).map(key => `$${key}`).join(", ")});`, bindings).collect();
  return result;
}

localTest("V1 meeting response: legacy renewal, same-seat epoch CAS and unchanged signal attempts", async () => {
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  // Never connect this fixture to a non-loopback endpoint.
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("isolated loopback database required");
  const namespace = "main";
  const database = `meeting_response_${randomBytes(8).toString("hex")}`;
  const root = new Surreal(); opened.push(root);
  await root.connect(url, { authentication: { username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root" } });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE ${database};`).collect();
  await root.use({ namespace, database });
  await root.query(`
    DEFINE TABLE user SCHEMAFULL PERMISSIONS FOR select FULL;
    DEFINE FIELD kind ON user TYPE string;
    DEFINE FIELD disabled_at ON user TYPE option<datetime>;
    DEFINE ACCESS participant ON DATABASE TYPE RECORD SIGNIN { RETURN type::record('user', $name); };
    CREATE user:a SET kind = 'human';
    CREATE user:b SET kind = 'human';
    CREATE user:c SET kind = 'human';
  `).collect();
  const scripts = await loadTemplateScripts();
  for (const version of [62, 69]) {
    const script = scripts.find(m => m.version === version);
    if (!script) throw new Error(`missing migration ${version}`);
    await root.query(script.sql).collect();
  }
  async function member(name: string) {
    const db = new Surreal(); opened.push(db);
    await db.connect(url, { namespace, database });
    await db.signin({ namespace, database, access: "participant", variables: { name } });
    return db;
  }
  const [a, b, c] = await Promise.all([member("a"), member("b"), member("c")]);
  const aj = "1".repeat(64), bj = "2".repeat(64), cj = "3".repeat(64);
  const created = await rpc<Snapshot>(a, "create", aj);
  const { id: room, code } = created.room;
  await rpc(a, "invite", room, ["b", "c"]);
  await rpc(b, "join", code, bj);
  await rpc(c, "join", code, cj);
  const extended = (db: Surreal, join: string, marker: number | null = null) => rpc<Snapshot>(db, "call", "renew", {
    room, join_id: join, include_recovery: true, recovery_from_epoch: marker,
  });
  const before = await extended(b, bj, 0);
  expect(before.recovery_epochs).toBeUndefined(); // a new client against the old database
  const legacyKeys = ["local_join", "members", "room", "server_unix", "workspace"];
  const memberKeys = ["join_id", "lease_expires_unix", "member"];
  expect(Object.keys(before).sort()).toEqual(legacyKeys);
  const migration = scripts.find(m => m.name === "125-meeting-response.surql");
  if (!migration) throw new Error("missing current migration");
  await root.query(migration.sql).collect();
  const initial = await extended(a, aj);
  const epoch = (s: Snapshot, join: string) => s.recovery_epochs?.find(m => m.join_id === join)?.epoch;
  expect(initial.recovery_epochs).toHaveLength(3);
  for (const j of [aj,bj,cj]) expect(epoch(initial, j)).toBe(0);
  expect(initial.room.version).toBe(before.room.version);
  expect(initial.members.map(m => m.join_id).sort()).toEqual([aj,bj,cj]);
  // Seed time-to-expiry in this synthetic database instead of sleeping or changing any lease constant.
  // The first renewal still calls the production path with the real server clock.
  async function gap(join: string, remaining: "30s" | "23s" | "19s" | "10s") {
    await root.query(`
      LET $lease = time::now() + ${remaining};
      UPDATE type::record('native_meeting_room', $room) SET members = array::map(members, |$m| IF $m.join_id = $join {
        { member: $m.member, join_id: $m.join_id, lease: $lease, recovery_epoch: $m.recovery_epoch, recovery_gap_until: $m.recovery_gap_until };
      } ELSE { $m; });
      UPDATE native_meeting_presence SET expires_at = $lease WHERE room = $room AND join_id = $join;
    `, { room, join }).collect();
  }
  await gap(bj, "30s");
  expect(epoch(await extended(b, bj, 0), bj)).toBe(0);
  await gap(bj, "23s");
  expect(epoch(await extended(b, bj, 0), bj)).toBe(0); // below 25s
  await gap(bj, "10s");
  const unmarked = await extended(b, bj);
  expect(epoch(unmarked, bj)).toBe(0); // no public marker until successful opted-in confirmation
  // An unmarked request was already committed while the client was waking. Consume
  // the short, server-observed gap receipt on the immediately following marked renewal.
  const recovered = await extended(b, bj, 0);
  expect(recovered.members.find(m => m.join_id === bj)!.lease_expires_unix).toBe(unmarked.members.find(m => m.join_id === bj)!.lease_expires_unix);
  expect(epoch(recovered, bj)).toBe(1);
  expect(recovered.members.find(m => m.join_id === bj)!.lease_expires_unix - recovered.server_unix).toBeLessThanOrEqual(45);
  expect(recovered.room.version).toBe(before.room.version);
  expect(epoch(await extended(a, aj), bj)).toBe(1);
  // Simulate a lost successful response and a late repeat after another long gap.
  await gap(bj, "10s");
  expect(epoch(await extended(b, bj, 0), bj)).toBe(1);
  await gap(bj, "10s");
  expect(epoch(await extended(b, bj, 1), bj)).toBe(2);
  await gap(bj, "10s");
  expect(epoch(await extended(b, bj, 0), bj)).toBe(2);
  await gap(cj, "19s");
  expect(epoch(await extended(c, cj), cj)).toBe(0);
  // Seed the expired gap receipt (no wall-clock sleep), without changing the live lease.
  await root.query(`UPDATE type::record('native_meeting_room', $room) SET members = array::map(members, |$m| IF $m.join_id = $join {
    { member: $m.member, join_id: $m.join_id, lease: $m.lease, recovery_epoch: $m.recovery_epoch, recovery_gap_until: time::now() - 1s };
  } ELSE { $m; });`, { room, join: cj }).collect();
  expect(epoch(await extended(c, cj, 0), cj)).toBe(0);
  await gap(cj, "19s");
  expect(epoch(await extended(c, cj, 0), cj)).toBe(1);
  const legacy = await rpc<Snapshot>(b, "renew", room, bj);
  expect(Object.keys(legacy).sort()).toEqual(legacyKeys);
  expect(legacy.members.every(m => Object.keys(m).sort().join() === memberKeys.join())).toBe(true);
  const all = await extended(a, aj);
  expect(epoch(all, bj)).toBe(2);
  expect(epoch(all, cj)).toBe(1);
  expect(epoch(all, aj)).toBe(0);
  // Actual concurrent authorized calls through the same existing command gate.
  // The database can reject a transaction conflict; a later ordinary renewal
  // repeats the SAME expected epoch, and a fulfilled reply must never disappear.
  function requireExpectedConflict(label: string, result: PromiseRejectedResult) {
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    expect(message).toMatch(/meeting:conflict|Transaction conflict/i);
    console.info("MEETING_RESPONSE_FORK_CONFLICT", label, message);
  }
  const twin = await member("b");
  await gap(bj, "19s");
  const duplicate = await Promise.allSettled([extended(b, bj, 2), extended(twin, bj, 2)]);
  let duplicateSuccess = 0;
  for (const response of duplicate) {
    if (response.status === "fulfilled") {
      duplicateSuccess++;
      expect(response.value.local_join).toBe(bj);
      expect(epoch(response.value, bj)).toBe(3);
    } else requireExpectedConflict("same-seat", response);
  }
  let observed = await extended(a, aj);
  if (duplicateSuccess > 0) expect(epoch(observed, bj)).toBe(3);
  else if (epoch(observed, bj) === 2) expect(epoch(await extended(b, bj, 2), bj)).toBe(3);
  observed = await extended(a, aj);
  expect(epoch(observed, bj)).toBe(3);
  expect(epoch(observed, cj)).toBe(1);
  await gap(bj, "19s");
  await gap(cj, "19s");
  const seats = [{ db: b, join: bj, expected: 3 }, { db: c, join: cj, expected: 1 }];
  const simultaneous = await Promise.allSettled(seats.map(seat => extended(seat.db, seat.join, seat.expected)));
  observed = await extended(a, aj);
  for (const [i, response] of simultaneous.entries()) {
    const seat = seats[i]!;
    if (response.status === "fulfilled") {
      expect(response.value.local_join).toBe(seat.join);
      expect(epoch(response.value, seat.join)).toBe(seat.expected + 1);
      expect(epoch(observed, seat.join)).toBe(seat.expected + 1); // do not mask a lost committed update
    } else {
      requireExpectedConflict("distinct-seats", response);
      if (epoch(observed, seat.join) === seat.expected) {
        expect(epoch(await extended(seat.db, seat.join, seat.expected), seat.join)).toBe(seat.expected + 1);
      }
    }
  }
  observed = await extended(a, aj);
  expect(epoch(observed, aj)).toBe(0);
  expect(epoch(observed, bj)).toBe(4);
  expect(epoch(observed, cj)).toBe(2);
  expect(observed.members.map(m => m.join_id).sort()).toEqual([aj,bj,cj]);
  expect(observed.room.version).toBe(before.room.version);
  // Scope and old seat semantics remain unchanged.
  await expect(extended(b, aj, 0)).rejects.toThrow("meeting:not_found");
  const first = hex(), next = hex(), offer = sdp("offer"), answer = sdp("answer");
  await rpc(a, "post_offer", room, aj, bj, 1, first, "direct", offer, hash(offer));
  await rpc(a, "post_offer", room, aj, bj, 2, next, "relay", offer, hash(offer));
  await expect(rpc(b, "post_answer", room, bj, aj, 1, first, hash(offer), answer, hash(answer))).rejects.toThrow("meeting:conflict");
  await rpc(b, "post_answer", room, bj, aj, 2, next, hash(offer), answer, hash(answer));
  const rows = await rpc<{ attempt: number; nonce: string }[]>(a, "poll_answers", room, aj);
  expect(rows.map(row => [row.attempt, row.nonce])).toEqual([[2, next]]);
  await rpc(b, "leave", room, bj);
  const bj2 = "4".repeat(64);
  await rpc(b, "join", code, bj2);
  const changed = await extended(b, bj2);
  expect(epoch(changed, bj2)).toBe(0);
  expect(epoch(changed, bj)).toBeUndefined();
  await expect(extended(b, bj, 2)).rejects.toThrow("meeting:not_found");
  console.info("MEETING_RESPONSE_FORK_WITNESS", JSON.stringify({ legacyKeys, members: 3, belowThreshold: 0, absentMarker: 0, expiredGap: 0, recoveredAfterUnmarkedCommit: 1, repeated: 1, next: 2, late: 2, otherSeat: 1, replacement: 0, duplicateEpoch: 3, concurrentEpochs: [4, 2], lateAnswerRejected: true }));
}, 30_000);
