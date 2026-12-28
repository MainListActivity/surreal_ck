import { RecordId } from "surrealdb";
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

    // These are ordinary, isolated records with every supported ID shape.
    // A legacy route alias and its SDK rendering must denote the same row.
    const identities = [
      ["workbook:1234abcd5678ef90", new RecordId("workbook", "1234abcd5678ef90")],
      ["workbook:ab34abcd5678ef90", new RecordId("workbook", "ab34abcd5678ef90")],
      ["workbook:12345", new RecordId("workbook", 12345)],
      ["workbook:9876543210987654", new RecordId("workbook", 9876543210987654n)],
      ["workbook:⟨12345⟩", new RecordId("workbook", "12345")],
      ["workbook:`case A-1`", new RecordId("workbook", "case A-1")],
    ] as const;
    for (const [route, id] of identities) {
      await writer.query("CREATE $id SET lifecycle = 'active', name = 'Fixture';", { id }).collect();
      const observed: WorkbookLifecycle[] = [];
      const watch = monitorWorkbookLifecycle(reader, route, next => observed.push(next));
      const wait = async (value: WorkbookLifecycle) => {
        const until = performance.now() + 5_000;
        while (observed.at(-1) !== value && performance.now() < until) await Bun.sleep(10);
        expect(observed.at(-1)).toBe(value);
      };
      try {
        await wait("active");
        await writer.query("UPDATE $id SET name = 'Edited';", { id }).collect();
        expect((await writer.query<[string[]]>("SELECT VALUE name FROM $id;", { id }).collect())[0]).toEqual(["Edited"]);
        await writer.query("UPDATE $id SET lifecycle = 'trash';", { id }).collect();
        await wait("trash");
        await writer.query("UPDATE $id SET lifecycle = 'active';", { id }).collect();
        await wait("active");
        expect((await writer.query<[string[]]>("SELECT VALUE name FROM $id;", { id }).collect())[0]).toEqual(["Edited"]);
      } finally { watch.stop(); }
    }
  } finally { await fork.close(); }
}, 20_000);
