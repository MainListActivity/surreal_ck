import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { Surreal } from "surrealdb";
import { SurrealQuotaOpsConsole } from "./quota-ops-console";

const binary = process.env.SURREAL_BINARY;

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

test.skipIf(!binary)("运营工作区归档筛选与 keyset 翻页在真实控制面库成立", async () => {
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
    await root.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE _system;").collect();
    await root.use({ namespace: "main", database: "_system" });
    for (const name of [
      "001-init.surql",
      "002-member-index-subject-optional.surql",
      "003-system-admin.surql",
      "004-quota-commercial-authority.surql",
      "005-quota-entitlement-reconciliation.surql",
      "006-quota-operations-observability.surql",
    ]) {
      await root.query(await readFile(new URL(`../../../shared/sql/system/${name}`, import.meta.url), "utf8")).collect();
    }
    await root.query(`
      CREATE platform_operator:alice CONTENT { subject: "operator:alice", display_name: "Alice", status: "active" };
      CREATE platform_operator_capability:alice_quota CONTENT { operator: platform_operator:alice, capability: "quota.read", status: "active", granted_by_subject: "fixture" };
      CREATE workspace:active_arch_probe CONTENT { db_name: "ws_active_arch_probe", owner_subject: "fixture", slug: "active-arch-probe", name: "active arch probe", status: "active" };
    `).collect();
    for (const index of [0, 1, 2]) {
      await root.query(`CREATE workspace:arch_page_${index} CONTENT {
        db_name: "ws_arch_page_${index}", owner_subject: "fixture", slug: "arch-page-${index}", name: "arch page ${index}", status: "archived"
      };`).collect();
    }

    const console = new SurrealQuotaOpsConsole({ db: root });
    const hidden = await console.search({ actor: { subject: "operator:alice" }, query: "arch-page", limit: 10 });
    expect(hidden?.results.some((result) => result.kind === "workspace" && result.workspace.slug.startsWith("arch-page-"))).toBe(false);

    const first = await console.search({
      actor: { subject: "operator:alice" }, query: "arch-page", limit: 2, workspaceStatus: "archived",
    });
    expect(first?.workspace_status).toBe("archived");
    expect(first?.results.map((result) => result.kind === "workspace" ? result.workspace.slug : "")).toEqual(["arch-page-0", "arch-page-1"]);
    expect(first?.workspace_next_cursor).toBe("workspace:arch_page_1");

    const second = await console.search({
      actor: { subject: "operator:alice" }, query: "arch-page", limit: 2,
      workspaceStatus: "archived", workspaceCursor: first?.workspace_next_cursor,
    });
    expect(second?.results.map((result) => result.kind === "workspace" ? result.workspace.slug : "")).toEqual(["arch-page-2"]);
    expect(second?.workspace_next_cursor).toBeNull();

    const all = await console.search({
      actor: { subject: "operator:alice" }, query: "arch-probe", limit: 10, workspaceStatus: "all",
    });
    expect(all?.results.some((result) => result.kind === "workspace" && result.workspace.slug === "active-arch-probe")).toBe(true);
  } finally {
    await root.close().catch(() => undefined);
    processHandle.kill("SIGTERM");
    await processHandle.exited;
  }
}, 30_000);
