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

for (const result of ["normal","cleanup-failed","cleanup-hung"] as const) {
  test(`SIGTERM during a genuine Bun HTTP response: ${result}`, async () => {
    const from = (file: string) => JSON.stringify(new URL(file, import.meta.url).pathname);
    const proc = Bun.spawn([process.execPath, "-e", `
      import { installShutdown } from ${from("./process-shutdown.ts")};
      import { drainServer } from ${from("./http-shutdown.ts")};
      const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:() => new Response(new ReadableStream({
        start(c){ c.enqueue(new Uint8Array([1])); },
      }))});
      installShutdown(async (_,stage)=>{
        const finishHttp=await drainServer(server,25,stage);
        stage("root");
        console.log("CLEANUP");
        await Bun.sleep(100);
        if (${JSON.stringify(result)}==="cleanup-failed") throw Error("fixture detail");
        if (${JSON.stringify(result)}==="cleanup-hung") await new Promise(()=>{});
        finishHttp?.();
      }, 800);
      console.log(server.port);
    `], {stdout:"pipe",stderr:"pipe"});
    try {
      const stdout = proc.stdout.getReader();
      const ready = await new Response((await stdout.read()).value).text();
      const port=Number(ready.trim());
      expect(port).toBeGreaterThan(0);
      const clientSignal=AbortSignal.timeout(4000);
      const client=await fetch(`http://127.0.0.1:${port}/`,{signal:clientSignal});
      const reader=client.body!.getReader();
      expect((await reader.read()).value?.[0]).toBe(1);
      const closed=reader.read().then(r=>r.done,()=>!clientSignal.aborted);
      proc.kill("SIGTERM");
      expect(await new Response((await stdout.read()).value).text()).toContain("CLEANUP");
      // Use a new TCP session: the listener has stopped while the child is still cleaning up.
      const connection = Bun.connect({hostname:"127.0.0.1",port,socket:{data(){}}});
      expect(await connection.then(s => { s.end(); return "accepted"; }, e => e.code)).toBe("ECONNREFUSED");
      expect(await proc.exited).toBe(result === "normal" ? 0 : 1);
      expect(await closed).toBe(true);
      const lines=(await new Response(proc.stderr).text()).trim().split("\n");
      expect(lines).toEqual(result === "normal" ? ["[server] shutdown forced in-flight HTTP connections"] :
        [`[server] shutdown failed stage=root reason=${result === "cleanup-hung" ? "deadline" : "error"}`]);
    } finally { if (proc.exitCode===null) proc.kill("SIGKILL"); }
  });
}
