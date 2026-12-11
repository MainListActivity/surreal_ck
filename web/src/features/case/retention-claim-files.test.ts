import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SurrealConn } from "../../lib/surreal";
import { getClaimFile, listClaimFiles } from "./retention-claim-files";

test("read-only list projects only final registrations, uses a bounded cursor, never fetches an object key", async () => {
  const calls: { q: string; binds: Record<string, unknown> }[] = [];
  const db: Pick<SurrealConn, "query"> = { query: async <T>(q: string, binds: Record<string, unknown> = {}) => {
    calls.push({ q, binds });
    return Array.from({length: 51}, (_, n) => ({id: "claim_attachment:test"+n, file_name: "示例"+n+".pdf"})) as T[];
  }};
  const page = await listClaimFiles(db);
  expect(page.more).toBe(true);
  expect(page.files).toHaveLength(50);
  expect(page.files[0]).toEqual({id: "claim_attachment:test0", name: "示例0.pdf"});
  await listClaimFiles(db, page.files.at(-1)!.id);
  expect(calls[0].q.trim()).toMatch(/^SELECT id, file_name FROM claim_attachment\s+ORDER BY id LIMIT 51;/);
  expect(calls[1].q).toContain("WHERE id > $cursor ORDER BY id LIMIT 51");
  expect(String(calls[1].binds.cursor)).toBe(page.files[49].id);
});

test("workspace-scoped download preserves original bytes; rejection does not save an error body", async () => {
  const bytes = new Uint8Array([0, 1, 255]);
  const signal = new AbortController().signal;
  const blob = await getClaimFile("ws-a", "claim_attachment:t", signal, async (path, opts) => {
    expect(path).toBe("/api/workspaces/ws-a/claims-portal/attachments/claim_attachment%3At/download");
    expect(opts).toMatchObject({method:"GET",credentials:"omit",cache:"no-store"});
    expect(opts?.signal).toBe(signal);
    return new Response(bytes);
  });
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  await expect(getClaimFile("ws-a", "claim_attachment:t", signal, async () => new Response(null,{status:403}))).rejects.toThrow();
});

test("read-only admin alone gets isolated, workspace-keyed controls; switching drops pending results", () => {
  const src = (name: string) => readFileSync(new URL(name,import.meta.url),"utf8");
  const parent = src("./CaseWorkbenchScreen.svelte");
  expect(parent).toContain('workspace?.slug && connectionState === "open" && isAdmin && !canWrite');
  expect(parent).toContain('{#key workspace.slug}<RetentionClaimDownloads slug={workspace.slug} />{/key}');
  const view = src("./RetentionClaimDownloads.svelte");
  expect(view).toContain('onDestroy(() => abort.abort())');
  expect(view).toMatch(/if \(!abort.signal.aborted\) \{\s*files =/);
  expect(view).toContain('if (!abort.signal.aborted) downloadFile(blob, file.name)');
  expect(view).not.toMatch(/ClaimsReconcileDialog|updateRecord|createRecord|POST|PUT|DELETE/);
});
