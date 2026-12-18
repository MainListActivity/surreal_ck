import { expect } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { Surreal } from "surrealdb";
import { createMemberManager } from "./member-manager";
import { connect, digest, fixture, getDbSession, type Input, namespace, prepare, readReplay, slug, state, systemName, workspaceName } from "./w5-selection-receipt-prototype.fixture";

export const crossRunner = process.env.W5_PROOF_MA_HONO_FIXTURE;
type BrowserMode = "blocked" | "headers" | "body";
export async function pairedProof(label: string, mode: "restart" | BrowserMode) {
  if (!crossRunner?.endsWith("/tests/fixtures/workspace-scope-cross-runner.mjs")) throw new Error("requires local paired harness");
  const seeded = await fixture(label);
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const issuer = "https://scope.example.test/t/fixture";
  const audience = "https://app.example.test";
  const original = await new SignJWT({ scope: "openid", client_id: "test-scope-client", email_verified: true, jti: randomUUID() })
    .setProtectedHeader({ alg: "RS256", kid: "cross-local-source" })
    .setSubject(seeded.actor).setAudience(audience).setIssuer(issuer).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  const proof = randomBytes(32).toString("base64url");
  const sourceDigest = createHash("sha256").update(original).digest("base64url");
  const internal = randomUUID();
  let input: Input = { ...seeded, sourceBinding: sourceDigest, proofBinding: digest(proof) };
  const onAuthority = await connect(systemName);
  let activeOperation: string | null = null;
  let checks = 0;
  const authority = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/current"
        || request.headers.get("X-Local-Fixture-Proof") !== internal) return new Response(null, { status: 403 });
      const body = await request.json() as Record<string, unknown>;
      if (body.operationId !== activeOperation || body.subject !== input.actor || body.database !== workspaceName
        || body.role !== input.role || body.sourceDigest !== sourceDigest) return new Response(null, { status: 403 });
      checks++;
      const current = await readReplay(onAuthority, input);
      if (current.kind !== "replay" || current.receipt.operation_id !== activeOperation) {
        return new Response(null, { status: 403 });
      }
      return Response.json({ revision: digest(current.receipt.authority) });
    },
  });
  const worker = Bun.spawn(["node", crossRunner], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    // Workerd uses short Unix socket names. TiKV may use a much longer TMPDIR on a disk-backed mount.
    env: { ...process.env, TMPDIR: "/tmp" },
  });
  const workerError = new Response(worker.stderr).text();
  const reader = worker.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function control<T>(data: Readonly<Record<string, unknown>>): Promise<T> {
    worker.stdin.write(JSON.stringify(data) + "\n");
    worker.stdin.flush();
    while (!buffer.includes("\n")) {
      const part = await Promise.race([reader.read(), Bun.sleep(15_000).then(() => null)]);
      if (part === null || part.done) {
        worker.kill();
        const why = (await workerError).match(/EADDRINUSE|EACCES|EPERM|ENOSPC|EPIPE|ENOMEM|Unix socket|failed to bind|SQLITE_CANTOPEN/i)?.[0];
        throw new Error(`local Worker did not reply: ${why ?? "unknown"}`);
      }
      buffer += decoder.decode(part.value, { stream: true });
    }
    const offset = buffer.indexOf("\n");
    const outerMessage = buffer.slice(0, offset);
    buffer = buffer.slice(offset + 1);
    return JSON.parse(outerMessage) as T;
  }
  type WorkerResult = { kind: "success" | "error"; receiptSource?: "minted" | "replayed"; signingCalls: number; ticketDigest?: string; expiresIn?: number };
  const callIdp = async (port: number, operationId: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/op`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: { "Content-Type": "application/json", "Authorization": `Basic ${btoa("test-scope-client:synthetic-client-secret")}` },
      body: JSON.stringify({ subjectToken: original, envelope: { operationId, proof } }),
    });
    return { status: response.status, body: await response.json() as WorkerResult };
  };
  async function select(db: Surreal, port: number) {
    const { payload } = await jwtVerify(original, publicKey, { issuer, audience, algorithms: ["RS256"] });
    if (payload.sub !== input.actor || payload.email_verified !== true || typeof payload.exp !== "number") throw new Error("fixture authentication failed");
    const outcome = await prepare(db, { ...input, sourceExpiresAtSeconds: payload.exp });
    if (outcome.kind === "rejected") return null;
    activeOperation = outcome.receipt.operation_id;
    const result = await callIdp(port, activeOperation);
    if (result.status === 200 && (await readReplay(db, input)).kind !== "replay") {
      throw new Error("current Origin authority no longer permits delivery");
    }
    return { outcome, ...result };
  }
  try {
    const identity = { user: input.actor, email: input.email, database: workspaceName, role: input.role };
    const origin = `http://127.0.0.1:${authority.port}/current`;
    let { port } = await control<{ port: number }>({
      action: "initialize", identity, origin, internal, sourcePublic: await exportJWK(publicKey),
    });
    if (mode !== "restart") {
      const js = await Bun.build({
        entrypoints: [new URL("../../../web/src/lib/workspace-read-request.ts", import.meta.url).pathname],
        format: "esm", target: "browser",
      });
      if (!js.success) throw new Error("test transport bundle failed");
      const transport = await js.outputs[0]!.text();
      let browserOperation: string | null = null;
      let calls = 0;
      const rows: Array<{ result: NonNullable<Awaited<ReturnType<typeof select>>>; readback: Awaited<ReturnType<typeof state>> }> = [];
      const db = await connect(systemName);
      const edge = Bun.serve({
        hostname: "127.0.0.1", port: 0, development: false,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (request.method === "GET" && path === "/") {
            return new Response("<!doctype html><title>Disposable workspace write proof</title>", {
              headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
            });
          }
          if (request.method === "GET" && path === "/transport.js") {
            return new Response(transport, { headers: { "Content-Type": "text/javascript" } });
          }
          if (request.method !== "POST" || path !== "/attempt") return new Response(null, { status: 404 });
          const wire = await request.json() as { requestId?: unknown };
          if (typeof wire.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(wire.requestId)
            || (browserOperation !== null && browserOperation !== wire.requestId)) return new Response(null, { status: 400 });
          browserOperation = wire.requestId;
          input = { ...input, requestId: browserOperation };
          const n = ++calls;
          const confirmed = await select(db, port);
          if (confirmed === null || confirmed.status !== 200) return new Response(null, { status: 409 });
          rows.push({ result: confirmed, readback: await state(input) });
          if (n === 1 && mode === "headers") {
            // The backend has durably completed, but the edge withholds its response.
            await Bun.sleep(6_300);
          }
          if (n === 1 && mode === "body") {
            // Headers and part of the legitimate body reach Chromium, then the
            // edge leaves the stream paused past the first-body deadline.
            await Bun.sleep(830);
            let tail: ReturnType<typeof setTimeout>;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"selected":'));
                tail = setTimeout(() => { controller.enqueue(new TextEncoder().encode('true}')); controller.close(); }, 6_300);
              },
              cancel() { clearTimeout(tail); },
            });
            return new Response(stream, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
          }
          return Response.json({ selected: true }, { headers: { "Cache-Control": "no-store" } });
        },
      });
      try {
        const script = new URL("../../../web/e2e/perf/workspace-write-retry.prototype.mjs", import.meta.url).pathname;
        const chromium = Bun.spawn(["node", script, `http://127.0.0.1:${edge.port}/`, mode], {
          stdout: "pipe", stderr: "pipe",
        });
        const browserStdout = new Response(chromium.stdout).text();
        const browserStderr = new Response(chromium.stderr).text();
        if (await chromium.exited !== 0) {
          const output = (await browserStderr).match(/Executable doesn't exist|Target page|Missing dependencies|fixture selection refused|AssertionError/)?.[0];
          throw new Error(`isolated browser failed: ${output ?? "unknown"}`);
        }
        const observation = JSON.parse(await browserStdout) as { mode: string; ms: number; attempts: number; succeeded: boolean };
        expect(observation).toMatchObject({ mode, attempts: 2, succeeded: true });
        expect(calls).toBe(mode === "blocked" ? 1 : 2);
        expect(rows).toHaveLength(calls);
        expect(rows[0]?.result.body).toMatchObject({ signingCalls: 1, receiptSource: "minted" });
        const winner = rows[0]!.readback;
        expect(winner.indexes).toHaveLength(1);
        expect(winner.people).toEqual([{ subject: input.actor }]);
        expect(winner.indexes[0]?.last_selected_at).toEqual(winner.receipts[0]?.stamp);
        if (rows.length === 2) {
          expect(rows[1]?.result.body).toMatchObject({ signingCalls: 1, receiptSource: "replayed" });
          expect(rows[1]?.result.body.ticketDigest === rows[0]?.result.body.ticketDigest).toBe(true);
          expect(rows[1]?.readback).toEqual(winner);
        }
        expect(await control<{ total: number; finished: number }>({ action: "audit" })).toEqual({ total: 1, finished: 1 });
        console.info(JSON.stringify({ ...observation, edgeEntries: calls, signatures: rows.at(-1)?.result.body.signingCalls,
          bindCommits: rows.filter(row => row.result.outcome.kind === "first").length }));
      } finally {
        edge.stop(true);
        await db.close();
      }
      return;
    }
    const a = await connect(systemName);
    let first;
    try {
      // Only the test checks this digest: pretend the caller never received the committed response.
      first = await select(a, port);
    } finally { await a.close(); }
    expect(first).toMatchObject({ status: 200, outcome: { kind: "first" }, body: { receiptSource: "minted", signingCalls: 1 } });
    const committed = await state(input);
    expect(committed.receipts).toHaveLength(1);
    expect(await control<{ total: number; finished: number }>({ action: "audit" })).toEqual({ total: 1, finished: 1 });

    ({ port } = await control<{ port: number }>({ action: "restart" }));
    const b = await connect(systemName);
    try {
      const replay = await select(b, port);
      expect(replay).toMatchObject({ status: 200, outcome: { kind: "replay" }, body: { receiptSource: "replayed", signingCalls: 0 } });
      expect(replay?.body.ticketDigest === first?.body.ticketDigest).toBe(true);
      expect(replay?.outcome.receipt.operation_id === first?.outcome.receipt.operation_id).toBe(true);
      expect(await state(input)).toEqual(committed);
      expect(await control<{ total: number; finished: number }>({ action: "audit" })).toEqual({ total: 1, finished: 1 });
      expect(checks).toBeGreaterThanOrEqual(4);

      const manager = createMemberManager({ getDbSession, namespace });
      expect(await manager.removeMember({ callerSubject: "owner-proof", slug, userId: "cross-proof" })).toMatchObject({ kind: "removed" });
      expect(await select(b, port)).toBeNull();
      const oldOperation = first?.outcome.receipt.operation_id;
      if (!oldOperation) throw new Error("missing the synthetic operation id");
      const denied = await callIdp(port, oldOperation);
      expect(denied.status).toBe(400);
      expect(denied.body.signingCalls).toBe(0);
      expect(await control<{ total: number; finished: number }>({ action: "audit" })).toEqual({ total: 1, finished: 1 });
    } finally { await b.close(); }
  } finally {
    try {
      worker.stdin.write('{"action":"stop"}\n');
      worker.stdin.end();
    } catch {
      // The fixture may have exited during startup; there is nothing to stop.
    }
    await reader.cancel().catch(() => {});
    await Promise.race([worker.exited, Bun.sleep(3_000)]);
    if (worker.exitCode === null) worker.kill();
    await worker.exited;
    authority.stop(true);
    await onAuthority.close();
  }
}
