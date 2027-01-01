import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import type { TrialStart } from "./pro-trial";
import { SurrealTrialJobStore } from "./pro-trial-job-store";

const binary = process.env.SURREAL_BINARY;

test.skipIf(!binary)("持久任务幂等、按发起人读取、跨连接接管及阻止旧租约更新", async () => {
  const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);
  const child = Bun.spawn([binary!, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", "local-test", "memory"], { stdout: "ignore", stderr: "ignore" });
  const a = new Surreal();
  const b = new Surreal();
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`${base}/health`).catch(() => null))?.ok) break;
      await Bun.sleep(30);
    }
    await a.connect(`${base}/rpc`, { authentication: { username: "root", password: "local-test" } });
    await a.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system;");
    await a.use({ namespace: "main", database: "_system" });
    await a.query(await Bun.file(new URL("../../../shared/sql/system/069-pro-trial-jobs.surql", import.meta.url)).text());
    await b.connect(`${base}/rpc`, { authentication: { username: "root", password: "local-test" }, namespace: "main", database: "_system" });
    const first = new SurrealTrialJobStore(async () => a);
    const restarted = new SurrealTrialJobStore(async () => b);
    const input: TrialStart = { subject: "owner", email: "owner@example.test", accountKey: "account", name: "Trial",
      slug: "trial", key: "original", offerRevision: "pro_trial_revision:test" };
    expect(await first.take()).toBeNull();
    const [id, replay] = await Promise.all([first.enqueue(input), restarted.enqueue(input)]);
    expect(replay).toBe(id);
    await expect(restarted.enqueue({ ...input, slug: "different" })).rejects.toMatchObject({ code: "trial-request-conflict" });
    expect(await restarted.status("other", id)).toBeNull();
    expect(await restarted.status(input.subject, id)).toEqual({ state: "queued" });

    const taken = await Promise.all([first.take(), restarted.take()]);
    const [job] = taken.filter(job => job !== null);
    expect(taken.filter(job => job !== null)).toHaveLength(1);
    expect(job).toMatchObject({ id, input });
    expect(await first.heartbeat(job!)).toBe(true);
    await first.progress(job!, { stage: "templates", completed: 2, total: 5 });
    expect(await restarted.status(input.subject, id)).toEqual({ state: "running", progress: { stage: "templates", completed: 2, total: 5 } });

    const second = await first.enqueue({ ...input, key: "second" });
    const other = await restarted.take();
    expect(other?.id).toBe(second);
    await restarted.progress(other!, { stage: "templates", completed: 1, total: 5, remainingSeconds: 30 });
    await first.progress(job!, { stage: "templates", completed: 2, total: 5, remainingSeconds: 20 });
    const third = await first.enqueue({ ...input, key: "third" });
    expect(await restarted.status(input.subject, third)).toEqual({ state: "queued", wait: { minSeconds: 20, maxSeconds: 25 } });
    expect(await restarted.status("other", third)).toBeNull();
    await a.query("DELETE pro_trial_job WHERE request_key INSIDE ['second', 'third'];");
    await a.query("UPDATE pro_trial_job SET available_at = time::now() - 1s;");
    expect(await restarted.take([id])).toBeNull();
    const recovered = await restarted.take();
    expect(recovered).toMatchObject({ id, input });
    expect(recovered?.lease).not.toBe(job?.lease);
    expect(await first.heartbeat(job!)).toBe(false);
    const failure = { state: "failed", error: { status: 503, code: "trial-delivery-failed", message: "try again", retryable: true } } as const;
    await first.finish(job!, failure);
    expect(await restarted.status(input.subject, id)).toMatchObject({ state: "running" });
    await restarted.finish(recovered!, failure);
    expect(await first.status(input.subject, id)).toEqual(failure);
    expect(await first.take()).toBeNull();
    expect(await restarted.enqueue(input)).toBe(id);
    expect(await first.status(input.subject, id)).toEqual({ state: "queued" });
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
    child.kill();
    await child.exited;
  }
}, 15_000);
