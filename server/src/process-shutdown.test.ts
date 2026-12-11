import { expect, test } from "bun:test";
import { employeeDrainBudget } from "./process-shutdown";

test("employee drain explicitly reserves abort grace and final cleanup", () => {
  expect(employeeDrainBudget(11_000, 30_000, 5_000)).toBe(3_000);
  expect(employeeDrainBudget(11_000, 500, 5_000)).toBe(500);
  expect(employeeDrainBudget(22_000, 30_000, 5_000)).toBe(1);
});
for (const mode of ["normal", "stuck", "rejected"] as const) {
  test(`real child handles SIGTERM: ${mode}`, async () => {
    const moduleUrl = new URL("./process-shutdown.ts", import.meta.url).pathname;
    const proc = Bun.spawn([process.execPath, "-e", `
      import { installShutdown } from ${JSON.stringify(moduleUrl)};
      installShutdown(async (_,stage) => {
        stage("leases");
        if (${JSON.stringify(mode)}==="stuck") await new Promise(()=>{});
        if (${JSON.stringify(mode)}==="rejected") throw Error("non-public detail");
      }, 150);
      setInterval(()=>{},1000);
      console.log("READY");
    `], { stdout:"pipe", stderr:"pipe" });
    try {
      const ready = await new Response((await proc.stdout.getReader().read()).value).text();
      expect(ready.trim()).toBe("READY");
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(mode === "normal" ? 0 : 1);
      const diagnostic = await new Response(proc.stderr).text();
      expect(diagnostic.trim()).toBe(mode === "normal" ? "" :
        `[server] shutdown failed stage=leases reason=${mode === "stuck" ? "deadline" : "error"}`);
    } finally { if (proc.exitCode === null) proc.kill("SIGKILL"); }
  });
}
