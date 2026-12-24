import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMemorySurrealFork, startRosterMemorySurrealFork } from "../../test/memory-surreal-fork";

async function testRoot<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "sck-test-fork-meta-"));
  try { return await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function childProgram(directory: string, lines: string) {
  const executable = join(directory, "fake-fork");
  await writeFile(executable, `#!${process.execPath}\n${lines}\n`);
  await chmod(executable, 0o700);
  return executable;
}

test("early process exit preserves exact exit code, known stderr evidence, bounded and redacted stderr tail", async () => {
  await testRoot(async temporaryRoot => {
    const marker = crypto.randomUUID();
    const binary = await childProgram(temporaryRoot, `
      const lines = ${JSON.stringify(marker)}.repeat(750) + "\\n" +
        Array.from({length: 33}, (_, i) => "untrusted text " + i).join("\\n") + "\\n" +
        "thread 'private-label' panicked at /private/ignored/tx.rs:18:4:\\n" +
        "range start is greater than range end in BTreeMap\\n" + ${JSON.stringify(marker)} + "\\n";
      await Bun.write(Bun.stderr, lines);
      process.exit(143);
    `);
    const options = { allowAll: true };
    const fork = startMemorySurrealFork(binary, options);
    try {
      const reason = await fork.ready().catch((error: unknown) => String(error));
      expect(reason).toContain("exited before readiness");
      expect(reason).toContain('"exitCode":143');
      expect(reason).toContain('"signal":null');
      expect(reason).toContain("rust panic [tx.rs:18:4]");
      expect(reason).toContain("invalid Rust map range");
      expect(reason).toContain('"truncated":true');
      expect(reason).not.toContain(marker);
      expect(reason).not.toContain("private-label");
      expect(reason).not.toContain("/private/ignored");
      expect(String(reason).match(/\[redacted\]/gu)?.length).toBeLessThanOrEqual(20);
    } finally { await fork.close(); }
  });
});

test("SIGTERM exit is not represented as ordinary 143", async () => {
  await testRoot(async temporaryRoot => {
    const binary = await childProgram(temporaryRoot, `
      process.kill(process.pid, "SIGTERM");
      await Bun.sleep(5000);
    `);
    const options = { allowAll: true };
    const fork = startMemorySurrealFork(binary, options);
    try {
      const reason = await fork.ready().catch((error: unknown) => String(error));
      expect(reason).toContain("exited before readiness");
      expect(reason).toContain('"exitCode":null');
      expect(reason).toContain('"signal":"SIGTERM"');
    } finally { await fork.close(); }
  });
});

test("readiness timeout does not report shutdown caused by the caller", async () => {
  await testRoot(async temporaryRoot => {
    const binary = await childProgram(temporaryRoot, "await Bun.sleep(15_000);");
    const options = { allowAll: true };
    const fork = startMemorySurrealFork(binary, options);
    try {
      const reason = await fork.ready().catch((error: unknown) => String(error));
      expect(reason).toContain("readiness timeout (3000 ms)");
      expect(reason).toContain('"signal":null');
      expect(reason).toContain('"exitCode":null');
    } finally { await fork.close(); }
  });
}, 6000);

const syntheticCommit = "a".repeat(40);
const fakeRosterBinary = async (temporaryRoot: string, capability: object, status = 200) => {
  return childProgram(temporaryRoot, `
    const bind = process.argv[process.argv.indexOf("--bind") + 1];
    const port = Number(bind.slice(bind.lastIndexOf(":") + 1));
    Bun.serve({ hostname: "127.0.0.1", port, fetch(request) {
      const path = new URL(request.url).pathname;
      return path === "/health" ? Response.json({ ok: true })
        : path === "/capabilities" ? Response.json(${JSON.stringify(capability)}, { status: ${status} })
          : new Response(null, { status: 404 });
    } });
  `);
};

test("roster fixture keeps JWKS and fork listeners distinct and requires exact live revision", async () => {
  await testRoot(async temporaryRoot => {
    const binary = await fakeRosterBinary(temporaryRoot, { build: { git_sha: syntheticCommit } });
    const fork = startRosterMemorySurrealFork(binary, [{ kid: "synthetic" }]);
    try {
      expect(new URL(fork.url).port).not.toBe(new URL(fork.issuer).port);
      expect(await (await fetch(`${fork.issuer}/jwks`)).json()).toEqual({ keys: [{ kid: "synthetic" }] });
      for (const path of ["/health", "/capabilities"]) {
        expect((await fetch(`${fork.issuer}${path}`)).status).toBe(404);
      }
      expect((await fork.ready(syntheticCommit))?.build?.git_sha).toBe(syntheticCommit);
    } finally { await fork.close(); }
  });
});

test("roster fixture readiness rejects missing or wrong build identity even after HTTP 200 without leaking body", async () => {
  const marker = crypto.randomUUID();
  const fixtures = [
    { payload: { keys: [{ fixture: marker }], [marker]: marker }, fields: ["keys"], unknown: 1, observed: null },
    { payload: { build: { git_sha: "b".repeat(40), fixture: marker }, error: marker }, fields: ["build", "error"], unknown: 0, observed: "b".repeat(40) },
  ];
  for (const fixture of fixtures) {
    await testRoot(async temporaryRoot => {
      const binary = await fakeRosterBinary(temporaryRoot, fixture.payload);
      const fork = startRosterMemorySurrealFork(binary, []);
      try {
        const result = await fork.ready(syntheticCommit).catch((error: unknown) => String(error));
        expect(typeof result).toBe("string");
        const raw = String(result);
        expect(raw).not.toContain(marker);
        const detail = JSON.parse(raw.slice(raw.indexOf("{")));
        expect(detail).toMatchObject({ stage: "identity", reason: "commit_mismatch", healthStatus: 200, capabilitiesStatus: 200,
          capabilityFields: { fields: fixture.fields, otherFieldCount: fixture.unknown },
          observedCommit: fixture.observed });
        expect(detail.pid).toBeGreaterThan(0);
        expect(String(detail.forkPort)).not.toBe(detail.jwksPort);
        expect(detail).toHaveProperty("exitCode");
        expect(detail).toHaveProperty("signal");
        expect(detail.exitCode !== null || detail.signal !== null).toBe(true);
      } finally { await fork.close(); }
    });
  }
});

test("roster fixture reports unsuccessful capability HTTP response and bounded fields, not arbitrary values", async () => {
  await testRoot(async temporaryRoot => {
    const marker = crypto.randomUUID();
    const binary = await fakeRosterBinary(temporaryRoot, { error: marker }, 503);
    const fork = startRosterMemorySurrealFork(binary, []);
    try {
      const result = await fork.ready(syntheticCommit).catch((error: unknown) => String(error));
      const raw = String(result);
      expect(raw).not.toContain(marker);
      const detail = JSON.parse(raw.slice(raw.indexOf("{")));
      expect(detail).toMatchObject({ stage: "capabilities", reason: "capability_http_error", healthStatus: 200, capabilitiesStatus: 503,
        capabilityFields: { fields: ["error"], otherFieldCount: 0 }, observedCommit: null });
      expect(detail.exitCode !== null || detail.signal !== null).toBe(true);
    } finally { await fork.close(); }
  });
});

test("roster early child exit retains the actual exit receipt and redacts stderr", async () => {
  await testRoot(async temporaryRoot => {
    const marker = crypto.randomUUID();
    const binary = await childProgram(temporaryRoot, `
      await Bun.write(Bun.stderr, ${JSON.stringify(marker)});
      process.exit(17);
    `);
    const fork = startRosterMemorySurrealFork(binary, []);
    try {
      const result = await fork.ready(syntheticCommit).catch((error: unknown) => String(error));
      const raw = String(result);
      expect(raw).not.toContain(marker);
      const detail = JSON.parse(raw.slice(raw.indexOf("{")));
      expect(detail).toMatchObject({ stage: "health", reason: "health_not_ready", healthStatus: null,
        capabilitiesStatus: null, exitCode: 17, signal: null });
      expect(detail.stderr.redacted_lines).toBeGreaterThan(0);
    } finally { await fork.close(); }
  });
});
