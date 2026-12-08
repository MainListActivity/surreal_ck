import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { Surreal } from "surrealdb";
import { PLATFORM_CONTENT_SCHEMA_VERSION } from "@surreal-ck/shared/platform-content-schema";
import { ensurePlatformContentSchema } from "./schema";

const binary = process.env.SURREAL_BINARY;
const migrationsDir = fileURLToPath(new URL("../../../shared/sql/platform-content/", import.meta.url));

async function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(address.port));
    });
  });
}

test.skipIf(!binary)("平台内容 schema 逐脚本通过实际配额 fork CLI validate", async () => {
  const names = (await readdir(migrationsDir)).filter((name) => /^\d{3}-.+\.surql$/u.test(name)).sort();
  expect(names).toHaveLength(PLATFORM_CONTENT_SCHEMA_VERSION);
  for (const name of names) {
    const child = Bun.spawn([binary!, "validate", join(migrationsDir, name)], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ name, exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
  }
}, 30_000);

test.skipIf(!binary)("平台内容 schema 在真实临时库从零迁移且重复应用安全", async () => {
  const port = await unusedPort();
  const password = crypto.randomUUID();
  const processHandle = Bun.spawn([binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  const root = new Surreal();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { ready = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { /* startup */ }
      if (ready) break;
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    await root.connect(`ws://127.0.0.1:${port}/rpc`, { authentication: { username: "root", password } });
    await root.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main;").collect();
    await root.use({ namespace: "main", database: "platform_content" });

    const first = await ensurePlatformContentSchema(root, { namespace: "main", database: "platform_content" });
    expect(first).toEqual({
      fromVersion: 0,
      toVersion: PLATFORM_CONTENT_SCHEMA_VERSION,
      appliedVersions: Array.from({ length: PLATFORM_CONTENT_SCHEMA_VERSION }, (_, index) => index + 1),
    });
    const second = await ensurePlatformContentSchema(root, { namespace: "main", database: "platform_content" });
    expect(second).toEqual({
      fromVersion: PLATFORM_CONTENT_SCHEMA_VERSION,
      toVersion: PLATFORM_CONTENT_SCHEMA_VERSION,
      appliedVersions: [],
    });
    const [versionRows] = await root.query<[Array<{ version: number }>]>("SELECT version FROM platform_content_schema_version:current;");
    expect(versionRows?.[0]?.version).toBe(PLATFORM_CONTENT_SCHEMA_VERSION);

    await root.query(`
      CREATE content_source:fixture CONTENT {
        source_key: "fixture.synthetic.cn", label: "fixture", base_url: "https://example.invalid",
        status: "active", allowed_actions: ["submit"]
      };
    `).collect();
    const duplicateSource = await root.query(`
      CREATE content_source:fixture_copy CONTENT {
        source_key: "fixture.synthetic.cn", label: "copy", base_url: "https://example.invalid/copy",
        status: "active", allowed_actions: ["submit"]
      };
    `).collect().then(() => null, (error: unknown) => error);
    expect(String(duplicateSource)).toContain("unique");
  } finally {
    await root.close().catch(() => undefined);
    processHandle.kill("SIGTERM");
    await processHandle.exited;
  }
}, 30_000);
