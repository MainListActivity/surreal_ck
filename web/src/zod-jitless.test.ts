import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

test("浏览器入口在任何共享 schema 之前执行 zod-jitless", () => {
  for (const entry of ["main.ts", "claims-startup.ts"]) {
    expect(readFileSync(new URL("./" + entry, import.meta.url), "utf8").startsWith('import "./zod-jitless";')).toBe(true);
  }
});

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
