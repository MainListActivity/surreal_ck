import { expect, test } from "bun:test";
import { startMemorySurrealFork } from "../../../server/test/memory-surreal-fork";
import { createBrowserConn } from "./surreal";
import { monitorWorkbookLifecycle, type WorkbookLifecycle } from "./workbook-lifecycle";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");

localTest("opened workbook lifecycle follows normal updates on the real local fork", async () => {
  const fork = startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal");
  try {
    await fork.ready();
    const scope = { namespace: "main", database: "workbook_lifecycle_fixture" };
    const writer = await fork.connect(scope);
    const reader = createBrowserConn(await fork.connect(scope) as never);
    await writer.query("DEFINE TABLE workbook SCHEMALESS; CREATE workbook:fixture SET lifecycle = 'active'; CREATE workbook:other SET lifecycle = 'active';").collect();
    const states: WorkbookLifecycle[] = [];
    const monitor = monitorWorkbookLifecycle(reader, "workbook:fixture", state => states.push(state));
    const waitState = async (state: WorkbookLifecycle) => {
      const until = performance.now() + 5_000;
      while (states.at(-1) !== state && performance.now() < until) await Bun.sleep(10);
      expect(states.at(-1)).toBe(state);
    };
    try {
      await waitState("active");
      const activeCount = states.length;
      await writer.query("UPDATE workbook:other SET lifecycle = 'trash';").collect();
      await writer.query("UPDATE workbook:fixture SET lifecycle = 'trash';").collect();
      await waitState("trash");
      expect(states.slice(activeCount)).toEqual(["trash"]);
      await writer.query("UPDATE workbook:fixture SET lifecycle = 'active';").collect();
      await waitState("active");
      expect(states.filter(value => value === "trash")).toHaveLength(1);
    } finally { monitor.stop(); }
  } finally { await fork.close(); }
}, 20_000);
