import { expect, test } from "bun:test";
import { join } from "node:path";

test.skipIf(process.env.RUN_DELIVERY_DRY_RUN !== "1")(
  "沙箱干跑 CLI 用真实订单检查点完成 Ubuntu 和 Rocky 交付、故障回滚及拉取式升级",
  async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "run", "acceptance/delivery-dry-run.ts"], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH, SURREAL_BINARY: process.env.SURREAL_BINARY, TMPDIR: process.env.TMPDIR },
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (status !== 0) throw new Error("演示命令失败（" + status + "）\n" + stderr);
    const events = stdout.trim().split("\n").map(line => JSON.parse(line) as {
      scenario: string; event: string; state?: string; stage?: string; checkpoint?: number; result?: string;
    });
    function trace(scenario: string) {
      return events.filter(row => row.scenario === scenario).flatMap(row => {
        if (row.event === "order") return [row.state];
        if (row.event === "lease") return [row.stage + "@" + row.checkpoint];
        if (row.event === "checkpoint") return [row.result + ":" + row.state];
        return [];
      });
    }
    const beforeDeploy = [
      "paid", "credentials_pending", "credentials_pending", "preflight@0", "plan:plan_ready",
      "consent_given", "provisioning@0", "advance:deploying", "deploying@0",
    ];
    expect(trace("success")).toEqual([
      ...beforeDeploy, "advance:handover", "handover@0", "advance:completed",
    ]);
    expect(trace("rhel")).toEqual(trace("success"));
    expect(trace("rollback")).toEqual([
      ...beforeDeploy, "failed:failed", "rolling_back", "rolling_back@0", "advance:rolled_back",
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "success", event: "ssh", stage: "deploying",
      licenseInstalled: true,
      checkpoints: ["preflight", "prepare-host", "artifacts", "install", "handoff"],
      steps: expect.arrayContaining([{ step: "transfer-artifact", result: "completed" }]),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "rollback", event: "ssh", stage: "deploying",
      licenseInstalled: false,
      checkpoints: ["preflight", "prepare-host", "artifacts"],
      steps: expect.arrayContaining([{ step: "install-stack", result: "command-failed" }]),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "success", event: "ssh", stage: "handover",
      steps: [{ step: "revoke-order-key", result: "completed" }],
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "success", event: "result", state: "completed", sshOpen: false, orderKeyPresent: false, credentialErased: true,
      agentKeyErased: true, localSshKeyErased: true, licenseInstalled: true,
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "rollback", event: "result", state: "rolled_back", resources: 0, otherOrderIntact: true, credentialErased: true,
      agentKeyErased: true, localSshKeyErased: true, licenseInstalled: false, sshOpen: false,
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "pull", event: "result", state: "upgraded", heartbeat: true, lastPull: "verified",
      receipt: "upgraded", disabled: true, sshOpen: false,
    }));
    expect(events).toContainEqual(expect.objectContaining({
      scenario: "rhel", event: "result", state: "completed", distributor: "rocky", runtime: "podman",
      licenseInstalled: true, orderKeyPresent: false, sshOpen: false, credentialErased: true,
    }));
    expect(stdout).not.toMatch(/activate-account|AGE-SECRET-KEY|Bearer |BEGIN PRIVATE KEY/u);
  },
  60_000,
);
