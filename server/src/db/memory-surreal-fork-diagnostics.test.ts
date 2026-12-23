import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";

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
