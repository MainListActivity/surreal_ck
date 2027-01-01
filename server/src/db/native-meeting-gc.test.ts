import { duringWorkspaceRemoval } from "./workspace-removal";
import { expect, test } from "bun:test";
import { createNativeMeetingBatchRunner, createNativeMeetingDataProbeRunner, sweepNativeMeetingWorkspaces } from "./native-meeting-gc";

const catalog = (names: string[], physical = names, readOnly: string[] = []): [string[], string[], { db_name: string; read_only: boolean }[]] => [
  names.filter(name => !readOnly.includes(name)),
  physical,
  names.map(db_name => ({ db_name, read_only: readOnly.includes(db_name) })),
];

test("会议清理只调用有版本栅栏的有界批次；单库失败不阻塞后续 workspace", async () => {
  const scopes: string[] = [];
  const failures: string[] = [];
  const batches: string[] = [];
  await sweepNativeMeetingWorkspaces({
    async use({ namespace, database }) {
      expect(namespace).toBe("fixture");
      scopes.push(database);
    },
    async query(sql) {
      expect(sql).toContain("status IN ['active', 'archived']");
      const oldCatalog = `SELECT VALUE db_name FROM workspace
      WHERE status IN ['active', 'archived'] AND !fn::hosted_workspace_write_state(id).read_only;
      RETURN object::keys((INFO FOR NS).databases);`;
      expect(sql.startsWith(oldCatalog)).toBe(true);
      expect(sql).toContain("fn::hosted_workspace_write_state(id).read_only AS read_only");
      const [writable, physical, entries] = catalog(["old", "busy", "unreachable", "next"]);
      return [[null, "unknown", ...writable], [...physical, "unknown"], [null, { db_name: "unknown", read_only: null }, ...entries]];
    },
  }, "fixture", async (namespace, database) => {
    expect(namespace).toBe("fixture");
    batches.push(database);
    if (database === "unreachable") throw new Error("fixture unavailable");
    return database === "busy";
  }, (database) => failures.push(database));
  expect(scopes).toEqual(["_system"]);
  expect(failures).toEqual(["unknown", "unreachable"]);
  expect(batches.filter((name) => name === "busy")).toHaveLength(8);
  expect(batches.at(-1)).toBe("next");
});

test("每个清理批次只在 HTTP 请求中选库；语句级错误不会被当作正常结束", async () => {
  let token = "fixture-root";
  let requests = 0;
  const runner = createNativeMeetingBatchRunner(
    "wss://db.example/prefix/rpc/?unused=1#unused",
    () => token,
    async (url, request) => {
      requests += 1;
      expect(String(url)).toBe("https://db.example/prefix/sql");
      expect(request?.method).toBe("POST");
      expect(request?.redirect).toBe("error");
      const headers = new Headers(request?.headers);
      expect(headers.get("surreal-ns")).toBe("fixture");
      expect(headers.get("surreal-db")).toBe("workspace_fixture");
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(request?.body).toContain("schema_version:current) >= 64");
      expect(request?.body).toContain("fn::meeting_gc()");
      expect(request?.body).toContain("schema_version:current) >= 127");
      expect(request?.body).toContain("fn::group_control_gc()");
      return Response.json(requests === 1 ? [{ status: "OK", result: true }] : [{ status: "ERR" }]);
    },
  );
  expect(await runner("fixture", "workspace_fixture")).toBe(true);
  token = "fixture-renewed";
  await expect(runner("fixture", "workspace_fixture")).rejects.toThrow("Meeting sweep statement failed");
  expect(requests).toBe(2);
});

test("没有会议数据的工作区跳过 meeting_gc，只保留一次轻量探测", async () => {
  const ran: string[] = [];
  const probed: string[] = [];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalog(["empty", "with-meeting"]); },
  }, "fixture", async (_namespace, database) => {
    ran.push(database);
    return false;
  }, () => {}, () => true, async (_namespace, database) => {
    probed.push(String(database));
    return { meeting: database === "with-meeting", group: false };
  });
  expect(probed).toEqual(["empty", "with-meeting"]);
  expect(ran).toEqual(["with-meeting"]);
});

test("会议数据探针严格验证三个原表查询和同请求的版本守卫群聊探针", async () => {
  let body = "";
  let group: unknown = false;
  const runner = createNativeMeetingDataProbeRunner(
    "wss://db.example/prefix/rpc",
    () => "fixture-root",
    async (_url, request) => {
      body = String(request?.body);
      return Response.json([
        { status: "OK", result: [] },
        { status: "OK", result: [] },
        { status: "OK", result: [] },
        { status: "OK", result: group },
      ]);
    },
  );
  await expect(runner("fixture", "workspace_fixture")).resolves.toEqual({ meeting: false, group: false });
  expect(body).toContain("roster_meeting");
  expect(body).toContain("native_meeting_room");
  expect(body).toContain("meeting_v2_room");
  expect(body).toContain("schema_version:current) >= 127");
  expect(body).toContain("fn::group_control_has_data()");
  group = true;
  await expect(runner("fixture", "workspace_fixture")).resolves.toEqual({ meeting: false, group: true });
  group = [];
  await expect(runner("fixture", "workspace_fixture")).rejects.toThrow("Group control data probe statement failed");
});

test("只有群聊短期数据时仍只走同一批请求，旧会议GC的分支关闭", async () => {
  const ran: { meeting: boolean; group: boolean }[] = [];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalog(["group-only", "meeting-only"]); },
  }, "fixture", async (_ns, _db, _signal, data) => {
    if (!data) throw new Error("missing separate probe flags");
    ran.push(data);
    return false;
  }, () => {}, () => true, async (_ns, db) => ({ meeting: db === "meeting-only", group: db === "group-only" }));
  expect(ran).toEqual([{ meeting: false, group: true }, { meeting: true, group: false }]);

  const seen: string[] = [];
  const runner = createNativeMeetingBatchRunner("wss://db.example/rpc", () => "fixture-root", async (_url, req) => {
    seen.push(String(req?.body));
    return Response.json([{ status: "OK", result: false }]);
  });
  await runner("fixture", "group-only", undefined, { meeting: false, group: true });
  await runner("fixture", "meeting-only", undefined, { meeting: true, group: false });
  expect(seen[0]).toContain("IF false AND (SELECT VALUE version FROM ONLY schema_version:current) >= 64");
  expect(seen[0]).toContain("IF true AND (SELECT VALUE version FROM ONLY schema_version:current) >= 127");
  expect(seen[1]).toContain("IF true AND (SELECT VALUE version FROM ONLY schema_version:current) >= 64");
  expect(seen[1]).toContain("IF false AND (SELECT VALUE version FROM ONLY schema_version:current) >= 127");
});

test("只读库仅探测/清理127临时控制数据，旧会议探测和GC保持关闭", async () => {
  const requests: string[] = [];
  const probe = createNativeMeetingDataProbeRunner("wss://db.example/rpc", () => "fixture-root", async (_url, req) => {
    requests.push(String(req?.body));
    return Response.json([{ status: "OK", result: [] }, { status: "OK", result: [] }, { status: "OK", result: [] }, { status: "OK", result: true }]);
  });
  const seen: unknown[] = [];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalog(["readonly"], ["readonly"], ["readonly"]); },
  }, "fixture", async (_ns, _db, _signal, data) => { seen.push(data); return false; }, () => {}, () => true, probe);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("RETURN []; RETURN []; RETURN [];");
  expect(requests[0]).not.toContain("FROM roster_meeting");
  expect(requests[0]).not.toContain("FROM native_meeting_room");
  expect(requests[0]).not.toContain("FROM meeting_v2_room");
  expect(seen).toEqual([{ meeting: false, group: true }]);
});

test("旧字符串目录与追加读态不一致时，仅明确双重可写才能跑旧会议", async () => {
  const seen: { db: string; meeting: boolean; group: boolean }[] = [];
  const failures: string[] = [];
  const catalogResult = [
    ["old-writable-now-readonly", "confirmed", "missing", "conflicting"],
    ["old-writable-now-readonly", "confirmed", "missing", "new-writable", "conflicting"],
    [
      { db_name: "old-writable-now-readonly", read_only: true },
      { db_name: "new-writable", read_only: false },
      { db_name: "confirmed", read_only: false },
      { db_name: "conflicting", read_only: false },
      { db_name: "conflicting", read_only: true },
    ],
  ];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalogResult; },
  }, "fixture", async (_ns, db, _signal, data) => {
    if (!data) throw new Error("missing data");
    seen.push({ db, ...data });
    return false;
  }, db => failures.push(db), () => true, async (_ns, _db, _signal, allowMeeting) => ({ meeting: allowMeeting === true, group: true }));
  expect(seen).toEqual([
    { db: "old-writable-now-readonly", meeting: false, group: true },
    { db: "confirmed", meeting: true, group: true },
    { db: "new-writable", meeting: false, group: true },
  ]);
  expect(failures).toEqual(["missing", "conflicting"]);
  await expect(sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalogResult.slice(0, 2); },
  }, "fixture", async () => { throw new Error("must not sweep without the third directory"); }, () => {})).rejects.toThrow("invalid meeting sweep catalog");
});

test("清扫跳过快照中已删除、登记残留和无登记的库，终止在途请求，继续其他库", async () => {
  const ran: string[] = [];
  const failed: string[] = [];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() {
      await duringWorkspaceRemoval("removed", async () => {});
      return catalog(["missing", "removed", "running", "next"], ["orphan", "removed", "running", "next"]);
    },
  }, "fixture", async (_ns, database, signal) => {
    ran.push(database);
    if (database === "running") {
      await duringWorkspaceRemoval(database, async () => {});
      signal?.throwIfAborted();
      return true;
    }
    return false;
  }, name => failed.push(name));
  expect(ran).toEqual(["running", "next"]);
  expect(failed).toEqual([]);
});

test("删除先开始时新一轮清扫也会让行，删除失败后会重新核对目录", async () => {
  const scans: string[] = [];
  const sweep = () => sweepNativeMeetingWorkspaces({
    async use() {},
    async query() { return catalog(["db"]); },
  }, "fixture", async (_ns, db) => { scans.push(db); return false; }, () => {});
  await expect(duringWorkspaceRemoval("db", async () => {
    await sweep();
    throw new Error("drop failed");
  })).rejects.toThrow("drop failed");
  expect(scans).toEqual([]);
  await sweep();
  expect(scans).toEqual(["db"]);
});
