// Company-fork regression, only in the existing isolated CI memory database.
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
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
async function rpc<T = unknown>(db: Surreal, op: string, ...args: unknown[]): Promise<T> {
  const bindings = Object.fromEntries(args.map((value, i) => [`arg${i}`, value]));
  const [result] = await db.query<[T]>(`RETURN fn::meeting_${op}(${Object.keys(bindings).map(key => `$${key}`).join(", ")});`, bindings).collect();
  return result;
}

localTest("V1 meeting page exit: refresh, replay, isolation and expiry", async () => {
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  // Never connect this fixture to a non-loopback endpoint.
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("isolated loopback database required");
  const namespace = "main";
  const database = `meeting_close_${randomBytes(8).toString("hex")}`;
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
  for (const version of [62, 69, 125, 126]) {
    const script = scripts.find(m => m.version === version);
    if (!script) throw new Error(`missing migration ${version}`);
    await root.query(script.sql).collect();
  }
  let access = "";
  async function member(name: string) {
    const db = new Surreal(); opened.push(db);
    await db.connect(url, { namespace, database });
    const signed = await db.signin({ namespace, database, access: "participant", variables: { name } });
    if (name === "b") access = signed.access;
    return db;
  }
  const [a, b, c] = await Promise.all([member("a"), member("b"), member("c")]);
  const aj = "1".repeat(64), bj = "2".repeat(64), cj = "3".repeat(64);
  const created = await rpc<Snapshot>(a, "create", aj);
  const { id: room, code } = created.room;
  await rpc(a, "invite", room, ["b", "c"]);
  await rpc(b, "join", code, bj);
  await rpc(c, "join", code, cj);
  const old = hex(), next = hex(), third = hex();
  const page = (db: Surreal, action: string, key: string, previous = "", join = bj) =>
    rpc<boolean>(db, "call", "page", { room, join_id: join, action, page: key, previous });
  const seats = async () => (await rpc<Snapshot>(a, "renew", room, aj)).members.map(m => m.join_id);
  expect(await page(b, "bind", old)).toBe(true);
  expect(await page(c, "close", old)).toBe(false);
  expect(await page(b, "bind", next)).toBe(false);
  expect(await page(b, "close", old)).toBe(true);
  expect(await seats()).toContain(bj);
  expect(await page(b, "cancel", old)).toBe(true);
  expect(await page(b, "close", old)).toBe(false);
  expect(await page(b, "bind", next, old)).toBe(true);
  expect(await page(b, "bind", third, old)).toBe(false);
  expect(await page(b, "leave", old)).toBe(false);
  expect(await page(b, "close", next)).toBe(true);
  expect(await page(b, "bind", third, next)).toBe(true);
  expect(await page(b, "close", next)).toBe(false);
  expect(await seats()).toEqual([aj,bj,cj]);
  // Exercise the actual HTTP transport and deadline, including a duplicate WSS notice.
  const response = await fetch(url.replace(/^ws/, "http"), {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", Accept: "application/json",
      "surreal-ns": namespace, "surreal-db": database, Authorization: `Bearer ${access}` },
    body: JSON.stringify({ id: 1, method: "query", params: ["RETURN fn::meeting_call('page', $input)", {
      input: { room, join_id: bj, page: third, action: "close", previous: "" },
    }] }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: [{ status: "OK", result: true }] });
  expect(await seats()).toContain(bj);
  await Bun.sleep(1500);
  expect(await page(b, "close", third)).toBe(true);
  await Bun.sleep(2700);
  expect(await seats()).toEqual([aj,cj]);
  const fresh = hex();
  await rpc(b, "join", code, fresh);
  expect(await page(b, "close", third)).toBe(false);
  expect(await page(b, "bind", old, "", fresh)).toBe(true);
  expect(await page(b, "leave", old, "", fresh)).toBe(true);
  expect(await seats()).toEqual([aj,cj]);
}, 20_000);
