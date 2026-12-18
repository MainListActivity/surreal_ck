import { describe, expect, test } from "bun:test";
import { CborCodec, StringRecordId } from "surrealdb";
import {
  checkHostPreviewSql, hostPreviewHolds, hostPreviewIdpFetch, hostPreviewReadRpc, runHostExpiryPreview,
} from "./expiry-host-preview";
import { previewExpiry } from "./expiry-plan";
import type { Queryable } from "../test-subjects/store";

const holds = "qa-hold-a,qa-hold-b,qa-hold-c,qa-hold-d,qa-hold-e";
const args = ["--protected-slugs", holds];
const signal = () => new AbortController().signal;

describe("origin single-purpose expiry preview", () => {
  test("requires exactly five distinct explicit holds, refuses applied/unknown modes and conflicting deployment holds", () => {
    const names = holds.split(",");
    expect(hostPreviewHolds(args)).toEqual(names);
    expect(hostPreviewHolds(args, "off", "qa-hold-a")).toEqual(names);
    for (const mode of ["approved", "requested", "true", "unknown"]) {
      expect(() => hostPreviewHolds(args, mode)).toThrow("expiry_not_off");
    }
    expect(() => hostPreviewHolds(args, "off", "qa-other-held")).toThrow("hold_policy_changed");
    for (const arg of [["--apply", holds], [...args, "--enable"], ["--protected-slugs", names.slice(0, 4).join(",")],
      ["--protected-slugs", names.slice(0, 4).concat(names[0]!).join(",")],
      ["--protected-slugs", "qa-hold-a,qa-hold-b,qa-hold-c,qa-hold-d,qa-hold-e;DROP"]]) {
      expect(() => hostPreviewHolds(arg)).toThrow("invalid_args");
    }
  });

  test("fixed read-only CBOR RPC uses header scope instead of USE and rejects write variants before sending", async () => {
    const codec = new CborCodec({ version: 1 });
    let calls = 0;
    const r = hostPreviewReadRpc({ username: "root", password: "test-only", signal: signal(),
      fetcher: async (url, init) => {
        calls++;
        expect(url).toBe("http://127.0.0.1:8000/rpc");
        expect(init?.redirect).toBe("error");
        const header = new Headers(init?.headers);
        expect(header.get("surreal-ns")).toBe("main");
        expect(header.get("surreal-db")).toBe("_system");
        const body = codec.decode<{ method: string; params: [string, { id: unknown }] }>(new Uint8Array(init?.body as ArrayBuffer));
        expect(body.method).toBe("query");
        expect(body.params[0]).toBe("SELECT envelope FROM ONLY $id;");
        expect(String(body.params[1].id)).toBe("platform_secret:fixture");
        return new Response(Uint8Array.from(codec.encode({ id: 1, result: [{ status: "OK", result: { envelope: "encrypted-fixture" } }] })).buffer,
          { headers: { "content-type": "application/cbor" } });
      } });
    expect(await r("_system").query("SELECT envelope FROM ONLY $id;", { id: new StringRecordId("platform_secret:fixture") }))
      .toEqual([{ envelope: "encrypted-fixture" }]);
    for (const sql of ["USE DB other;", "UPDATE test_subject SET expires_at=time::now();",
      "SELECT id FROM test_subject; DELETE test_subject;", "RETURN IF true { (DELETE test_subject) } ELSE { [] };",
      "SELECT fn::mutating() FROM test_subject;", "RETURN IF true { http::post('x', 'y') } ELSE { [] };",
      "SELECT id FROM test_subject /* not approved */", "SELECT id FROM test_subject -- comment"]) {
      expect(() => checkHostPreviewSql(sql)).toThrow("unsafe_sql");
    }
    expect(() => r("platform_content")).toThrow("unsafe_db");
    expect(() => hostPreviewReadRpc({ username: "root", password: "test-only", signal: signal(), url: "https://example.invalid/rpc" }))
      .toThrow("unsafe_db");
    expect(calls).toBe(1);
    const missing = hostPreviewReadRpc({ username: "root", password: "test-only", signal: signal(), fetcher: async () => new Response(
      Uint8Array.from(codec.encode({ id: 1, result: [{ status: "ERR", result: "withhold raw engine message" }] })).buffer,
      { headers: { "content-type": "application/cbor" } }) });
    await expect(missing("ws_missing").query("SELECT id FROM user;")).rejects.toThrow("unexpected_rpc_result");
  });

  test("IdP permits only the two existing same-origin GETs without redirecting or sending a body", async () => {
    let calls = 0;
    const request = hostPreviewIdpFetch(new URL("https://idp.example.invalid"), signal(), async (_url, init) => {
      calls++; expect(init?.method).toBe("GET"); expect(init?.redirect).toBe("error");
      return Response.json({ eligible: true });
    });
    await request("https://idp.example.invalid/admin/tenants");
    await request("https://idp.example.invalid/admin/tenants/tenant-a/users/subject-a/test-kit-expiry", { method: "GET" });
    for (const [path, method] of [["https://another.example.invalid/admin/tenants", "GET"],
      ["https://idp.example.invalid/admin/tenants/tenant-a/users/subject-a/test-kit-expiry", "POST"],
      ["https://idp.example.invalid/admin/tenants/tenant-a/users", "GET"],
      ["https://idp.example.invalid/admin/tenants?next=other", "GET"],
      ["https://u:p@idp.example.invalid/admin/tenants", "GET"]] as const) {
      await expect(request(path, { method })).rejects.toThrow("unsafe_idp");
    }
    await expect(request("https://idp.example.invalid/admin/tenants", { method: "GET", body: "unexpected" })).rejects.toThrow("unsafe_idp");
    expect(calls).toBe(2);
  });

  test("same actionable, held and not-due classification and fingerprint as the console, with no output secrets", async () => {
    const rows = {
      due: { subject: "due", email: "qa-due@qa.maplayer.top", origin: "test-kit:one", created_at: "2026-12-01T00:00:00Z" },
      hold: { subject: "hold", email: "qa-hold@qa.maplayer.top", origin: "test-kit:other", created_at: "2026-12-01T00:00:00Z" },
      fresh: { subject: "fresh", email: "qa-fresh@qa.maplayer.top", origin: "test-kit:other", created_at: "2026-12-18T00:00:00Z" },
    };
    const positives: string[] = [];
    const db: Queryable = {
      async query(sql, bindings) {
        checkHostPreviewSql(sql);
        if (sql.includes("SELECT subject FROM test_subject WHERE string::starts_with")) return [Object.values(rows).map(({ subject }) => ({ subject }))];
        if (sql.includes("FROM test_subject WHERE subject =")) {
          const subject = bindings?.subject as keyof typeof rows;
          return rows[subject] ? [[rows[subject]]] : [[]];
        }
        if (sql.includes("FROM workspace WHERE owner_subject =") && bindings?.subject === "hold")
          return [[{ slug: "qa-hold-a", id: "workspace:hold", test_origin: "test-kit:other" }]];
        return [[]];
      },
    };
    const config = { db, wsDb: async () => { throw new Error("workspace not expected"); }, now: new Date("2026-12-18T12:00:00Z"),
      protectedEmails: [], protectedSubjects: [], protectedSlugs: hostPreviewHolds(args) };
    const actual = await runHostExpiryPreview(config, async (subject) => { positives.push(subject); return true; });
    const expected = await previewExpiry({ ...config, idp: async (_id, write) => { expect(write).toBeFalse(); return true; } });
    expect(actual).toEqual(expected);
    expect(actual.rows.map((x) => [x.subject, x.mode])).toEqual([["due", "eligible"], ["fresh", "not_due"], ["hold", "held"]]);
    expect(actual.protectionSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(actual.dryRun).toBeTrue();
    expect(positives).toEqual(["due"]);
    expect(JSON.stringify(actual)).not.toContain("@");
  });

  test("CLI refuses enable/mutation inputs before configuration or logging", async () => {
    for (const [given, env, reason] of [
      [args, { TEST_KIT_EXPIRY_MODE: "approved" }, "expiry_not_off"],
      [["--apply", holds], {}, "invalid_args"],
    ] as const) {
      const child = Bun.spawn([process.execPath, "run", "--no-env-file", new URL("./expiry-host-preview-cli.ts", import.meta.url).pathname, ...given],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env, SURREAL_ROOT_PASS: "never-print-this-fixture" } });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(2);
      expect(JSON.parse(out)).toEqual({ error: "preview_blocked", reason });
      expect(err).toBe("");
    }
  });
});
