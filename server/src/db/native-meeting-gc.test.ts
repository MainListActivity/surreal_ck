import { duringWorkspaceRemoval } from "./workspace-removal";
import { expect, test } from "bun:test";
import { createNativeMeetingBatchRunner, createNativeMeetingDataProbeRunner, sweepNativeMeetingWorkspaces } from "./native-meeting-gc";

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
      expect(sql).toContain("!fn::hosted_workspace_write_state(id).read_only");
      return [["old", "busy", "unreachable", "next"], ["old", "busy", "unreachable", "next"]];
    },
  }, "fixture", async (namespace, database) => {
    expect(namespace).toBe("fixture");
    batches.push(database);
    if (database === "unreachable") throw new Error("fixture unavailable");
    return database === "busy";
  }, (database) => failures.push(database));
  expect(scopes).toEqual(["_system"]);
  expect(failures).toEqual(["unreachable"]);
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
    async query() { return [["empty", "with-meeting"], ["empty", "with-meeting"]]; },
  }, "fixture", async (_namespace, database) => {
    ran.push(database);
    return false;
  }, () => {}, () => true, async (_namespace, database) => {
    probed.push(String(database));
    return database === "with-meeting";
  });
  expect(probed).toEqual(["empty", "with-meeting"]);
  expect(ran).toEqual(["with-meeting"]);
});

test("会议数据探针只接受三个成功的表查询，并且空结果返回 false", async () => {
  let body = "";
  const runner = createNativeMeetingDataProbeRunner(
    "wss://db.example/prefix/rpc",
    () => "fixture-root",
    async (_url, request) => {
      body = String(request?.body);
      return Response.json([
        { status: "OK", result: [] },
        { status: "OK", result: [] },
        { status: "OK", result: [] },
      ]);
    },
  );
  await expect(runner("fixture", "workspace_fixture")).resolves.toBe(false);
  expect(body).toContain("roster_meeting");
  expect(body).toContain("native_meeting_room");
  expect(body).toContain("meeting_v2_room");
});

test("清扫跳过快照中已删除、登记残留和无登记的库，终止在途请求，继续其他库", async () => {
  const ran: string[] = [];
  const failed: string[] = [];
  await sweepNativeMeetingWorkspaces({
    async use() {},
    async query() {
      await duringWorkspaceRemoval("removed", async () => {});
      return [["missing", "removed", "running", "next"], ["orphan", "removed", "running", "next"]];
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
    async query() { return [["db"], ["db"]]; },
  }, "fixture", async (_ns, db) => { scans.push(db); return false; }, () => {});
  await expect(duringWorkspaceRemoval("db", async () => {
    await sweep();
    throw new Error("drop failed");
  })).rejects.toThrow("drop failed");
  expect(scans).toEqual([]);
  await sweep();
  expect(scans).toEqual(["db"]);
});
