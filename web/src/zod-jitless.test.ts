import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { build } from "vite";
import { browserZodJitless } from "../vite.config";

for (const entry of ["zod", "zod/mini"] as const) {
  test(`实际构建 ${entry} 消费者：守卫在 schema 创建前启用，去掉守卫则关闭`, async () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const tmp = await mkdtemp(join(root, ".fixture-zod-order-"));
    try {
      const main = join(tmp, "fixture.ts");
      await writeFile(main, `
        import { config, object, string } from ${JSON.stringify(entry)};
        const before = config().jitless === true;
        const schema = object({ fixture: string() });
        console.log(JSON.stringify({
          before,
          accepts: schema.safeParse({ fixture: "ok" }).success,
          rejects: !schema.safeParse({ fixture: 42 }).success,
        }));
      `);
      for (const guarded of [false, true]) {
        const result = await build({
          root, configFile: false, logLevel: "silent",
          plugins: guarded ? [browserZodJitless()] : [],
          build: { write: false, minify: false, lib: { entry: main, formats: ["es"] } },
        });
        const bundle = Array.isArray(result) ? result[0] : result;
        if (!bundle || !("output" in bundle)) throw new Error("expected one in-memory fixture build");
        const chunk = bundle.output.find(output => output.type === "chunk" && output.isEntry);
        if (chunk?.type !== "chunk") throw new Error("fixture bundle has no entry");
        const executable = Bun.spawnSync(["node", "--input-type=module"], {
          stdin: Buffer.from(chunk.code), stdout: "pipe", stderr: "pipe",
        });
        expect(executable.exitCode, executable.stderr.toString()).toBe(0);
        expect(JSON.parse(executable.stdout.toString())).toEqual({
          before: guarded, accepts: true, rejects: true,
        });
      }
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  }, 15_000);
}

test("zod-jitless 先执行时共享 schema 初始化不触发 eval 能力探测", async () => {
  const script = `
    await import("./web/src/zod-jitless.ts");
    await import("./shared/src/roster-meeting-voting.ts");
    const { util } = await import("zod");
    let owner = util.allowsEval;
    let descriptor;
    while (owner && !descriptor) {
      descriptor = Object.getOwnPropertyDescriptor(owner, "value");
      owner = Object.getPrototypeOf(owner);
    }
    console.log(typeof descriptor?.get);
  `;
  const proc = Bun.spawn(["bun", "-e", script], {
    cwd: new URL("../../", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  // getter 还在说明 allowsEval.value 从未被读取；若 schema 初始化触达它，Zod 会用 Function("") 探测 eval。
  expect(stdout.trim()).toBe("function");
});
