import { expect, test } from "bun:test";

const guard = JSON.stringify(new URL("./process-rejection.ts", import.meta.url).pathname);
const alerts = JSON.stringify(new URL("./ops-alert/ops-alert.ts", import.meta.url).pathname);

test("Bun isolates rejections, logs each chain and sends one critical company alert", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import { installRejectionGuard } from ${guard};
    import { createOpsAlerter } from ${alerts};
    installRejectionGuard(createOpsAlerter({
      dedupeMs: 1800000,
      senders: [{ name: "company", send: async alert => console.log(JSON.stringify(alert)) }],
    }));
    const fail = () => Promise.reject(new Error("fixture-rejection", { cause: new Error("fixture-cause token=private-data") }));
    fail();
    setTimeout(() => { fail(); }, 15);
    setTimeout(() => console.log("still running"), 80);
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code).toBe(0);
  expect(out).toContain("still running");
  expect(out.match(/"severity":"critical"/g)).toHaveLength(1);
  expect(out).not.toContain("fixture");
  expect(err.match(/\[server\] unhandledRejection/g)).toHaveLength(2);
  expect(err).toContain("fixture-cause");
  expect(err).toContain("at fail");
  expect(err).not.toContain("private-data");
});

test("a failed alert cannot loop, and uncaught exceptions remain fatal", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import { installRejectionGuard } from ${guard};
    installRejectionGuard(async () => { throw Error("delivery"); });
    Promise.reject(null);
    setTimeout(() => { throw Error("fatal-exception"); }, 50);
  `], { stdout: "ignore", stderr: "pipe" });
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).not.toBe(0);
  expect(err.match(/delivery failed/g)).toHaveLength(1);
  expect(err).toContain("fatal-exception");
});
