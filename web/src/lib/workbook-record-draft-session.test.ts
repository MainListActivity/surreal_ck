import { afterEach, beforeEach, expect, test } from "bun:test";
import type { RecordIdString } from "@surreal-ck/shared/dto";
import { activateRecordDraftSession, configureSessionDrafts, loadDrafts, recordDraftNamespace, retireRecordDraftSession, saveDraft } from "./session-draft";
import { workbookRowDraftPersistence as persistence, type RowDraftSheet, type RowDraftSnapshot } from "./workbook-record-draft-session";

const sheet = { id: "sheet:example" as RecordIdString, tableName: "ent_example",
  columns: [
    { key: "name", label: "Name", fieldType: "text", required: true },
    { key: "date", label: "Date", fieldType: "date" },
    { key: "amount", label: "Amount", fieldType: "decimal", required: true },
  ] } satisfies RowDraftSheet;
const workbook = "workbook:example";
const draftId = "__draft:synthetic" as RecordIdString;
const date = new Date("2026-12-28T00:00:00.000Z");
let stored: Map<string, string>;
let denied: boolean;
let previous: unknown;
let hadWindow: boolean;
beforeEach(() => {
  stored = new Map();
  denied = false;
  hadWindow = "window" in globalThis;
  previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { sessionStorage: {
    get length() { return stored.size; },
    getItem: (key: string) => stored.get(key) ?? null,
    key: (index: number) => [...stored.keys()][index] ?? null,
    removeItem: (key: string) => { stored.delete(key); },
    setItem: (key: string, value: string) => {
      if (denied) throw new Error("Synthetic storage unavailable");
      stored.set(key, value);
    },
  } };
  configureSessionDrafts("synthetic-account", "synthetic-ws-one");
  activateRecordDraftSession("synthetic-revision-one");
});
afterEach(() => {
  retireRecordDraftSession();
  if (hadWindow) (globalThis as { window?: unknown }).window = previous;
  else delete (globalThis as { window?: unknown }).window;
});
function snapshot(pending = false): RowDraftSnapshot {
  return {
    draftsBySheet: { [sheet.id]: [{ id: draftId, values: { name: "Synthetic draft", date, amount: null } }] },
    pendingCreatesBySheet: pending ? new Map([[sheet.id, new Map([[draftId, "ent_example:synthetic_intent"]])]]) : new Map(),
  };
}

test("unfinished row stores exact typed fields and stable identity only in its ordinary tab context", () => {
  const scope = persistence.namespace()!;
  expect(persistence.save(scope, workbook, [sheet], snapshot(true))).toBe(true);
  const readback = persistence.load(scope, workbook, [sheet]);
  expect(readback.draftsBySheet[sheet.id]).toEqual(snapshot().draftsBySheet[sheet.id]);
  expect(readback.pendingCreatesBySheet.get(sheet.id)?.get(draftId)).toBe("ent_example:synthetic_intent");
  // Ordinary workbook/workspace navigation uses its own restored context.
  expect(persistence.load(scope, "workbook:other", [sheet]).draftsBySheet).toEqual({});
  configureSessionDrafts("synthetic-account", "synthetic-ws-two");
  const secondScope = persistence.namespace()!;
  expect(persistence.load(secondScope, workbook, [sheet]).draftsBySheet).toEqual({});
  configureSessionDrafts("synthetic-account", "synthetic-ws-one");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet[sheet.id]).toEqual(snapshot().draftsBySheet[sheet.id]);
  // Same-account normal reconfiguration/renewal does not retire the tab.
  configureSessionDrafts("synthetic-account", "synthetic-ws-one");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet[sheet.id]).toHaveLength(1);
});

test("normal session retirement removes new rows and their active cell captures; ordinary cell policy stays intact", () => {
  const scope = persistence.namespace()!;
  expect(persistence.save(scope, workbook, [sheet], snapshot())).toBe(true);
  const active = { kind: "grid-cell" as const, key: "sheet/draft/name", label: "draft cell", value: { rowId: draftId, text: "Synthetic active input" }, pagePath: "" };
  expect(saveDraft(active, recordDraftNamespace())).toBe(true);
  expect(saveDraft({ ...active, key: "existing", value: { rowId: "ent_example:existing", text: "Synthetic existing input" } }, recordDraftNamespace())).toBe(true);
  configureSessionDrafts("synthetic-account", "synthetic-ws-two");
  expect(persistence.save(persistence.namespace()!, workbook, [sheet], snapshot())).toBe(true);
  retireRecordDraftSession();
  expect(recordDraftNamespace()).toBeNull();
  expect(saveDraft({ ...active, recordSession: "synthetic-revision-one" }, recordDraftNamespace())).toBe(false); // a late normal capture is inert after retirement
  expect(persistence.save(scope, workbook, [sheet], snapshot())).toBe(false);
  configureSessionDrafts("synthetic-account", "synthetic-ws-one");
  activateRecordDraftSession("synthetic-revision-two");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet).toEqual({});
  expect(loadDrafts("grid-cell").map(entry => entry.key)).toEqual(["existing"]);
  configureSessionDrafts("synthetic-account", "synthetic-ws-two");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet).toEqual({});
  retireRecordDraftSession();
  configureSessionDrafts("synthetic-new-account", "synthetic-ws-one");
  activateRecordDraftSession("synthetic-revision-one");
  expect(loadDrafts("grid-row")).toEqual([]);
});

test("storage cannot confirm preservation, so caller receives a real failure without losing previous durable snapshot", () => {
  const scope = persistence.namespace()!;
  expect(persistence.save(scope, workbook, [sheet], snapshot())).toBe(true);
  const newSnapshot = snapshot();
  newSnapshot.draftsBySheet[sheet.id][0].values.name = "Synthetic later draft";
  denied = true;
  expect(persistence.save(scope, workbook, [sheet], newSnapshot)).toBe(false);
  denied = false;
  expect(persistence.load(scope, workbook, [sheet]).draftsBySheet[sheet.id][0].values.name).toBe("Synthetic draft");
  expect(persistence.save(scope, workbook, [sheet], { draftsBySheet: {}, pendingCreatesBySheet: new Map() })).toBe(true);
  expect(loadDrafts("grid-row")).toEqual([]);
});

test("a normal new confirmed browser revision cannot revive earlier unfinished draft entries after suspension", () => {
  const originalScope = persistence.namespace()!;
  expect(persistence.save(originalScope, workbook, [sheet], snapshot())).toBe(true);
  // Ordinary same revision renewal preserves the current input.
  activateRecordDraftSession("synthetic-revision-one");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet[sheet.id]).toHaveLength(1);
  // No usable scope while the established local session cannot be verified.
  activateRecordDraftSession(null);
  expect(persistence.namespace()).toBeNull();
  expect(persistence.load(originalScope, workbook, [sheet]).draftsBySheet).toEqual({});
  // The next legitimately established session is a new local revision.
  activateRecordDraftSession("synthetic-revision-two");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet).toEqual({});
  expect(loadDrafts("grid-row")).toHaveLength(0);
  expect(persistence.save(originalScope, workbook, [sheet], snapshot())).toBe(false);
});

test("confirmation of a restored row already present in the current table removes the draft without a second display row", async () => {
  const { recordDrafts } = await import("./record-drafts");
  const persisted = { id: "ent_example:synthetic_intent" as RecordIdString, values: { name: "Synthetic draft", amount: 9 } };
  const drafts = snapshot().draftsBySheet;
  const result = recordDrafts.promote(sheet.id, [persisted, drafts[sheet.id][0]], drafts, draftId, persisted);
  expect(result.rows).toEqual([persisted]);
  expect(result.draftsBySheet).toEqual({});
});

test("failure to configure a different ordinary workspace leaves no active draft scope", () => {
  const original = persistence.namespace()!;
  expect(persistence.save(original, workbook, [sheet], snapshot())).toBe(true);
  const actualWindow = (globalThis as { window?: unknown }).window;
  try {
    (globalThis as { window?: unknown }).window = {
      get sessionStorage() { throw new Error("Synthetic storage denied"); },
    };
    configureSessionDrafts("synthetic-account", "synthetic-ws-two");
    activateRecordDraftSession("synthetic-revision-one");
    expect(persistence.namespace()).toBeNull();
    expect(persistence.load(original, workbook, [sheet]).draftsBySheet).toEqual({});
  } finally {
    (globalThis as { window?: unknown }).window = actualWindow;
  }
  expect(persistence.namespace()).toBeNull();
  configureSessionDrafts("synthetic-account", "synthetic-ws-two");
  expect(persistence.load(persistence.namespace()!, workbook, [sheet]).draftsBySheet).toEqual({});
});
