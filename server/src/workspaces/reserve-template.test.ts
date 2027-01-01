import { expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { splitReserveTemplate, verifyReserve } from "./reserve-template";
import { reserveEnabled } from "./workspace-reserve";
import { env, overrideEnv } from "../env";

test("预建阶段移除全部入口，遇到未审核入口拒绝构建", async () => {
  const scripts = await loadTemplateScripts();
  const { base, access } = splitReserveTemplate(scripts);
  expect(base.map(item => item.sql).join("\n")).not.toMatch(/DEFINE (ACCESS|API) /iu);
  expect(access.match(/^DEFINE (ACCESS|API) /gmu)?.length).toBeGreaterThan(0);
  expect(() => splitReserveTemplate([{ version: 105, name: "unknown", sql: "DEFINE ACCESS new;" }])).toThrow();
});

test("索引未完成时等待，失败、缺少报告或存在访问入口时禁止入池", async () => {
  const db = (states: string[], exposed = false) => ({
    async query(sql: string) {
      if (sql.startsWith("INFO FOR DB")) return [{ tables: { user: "table" }, accesses: exposed ? {admin: {}} : {}, apis: {}, users: {} }, []];
      if (sql.startsWith("INFO FOR TABLE")) return [{ indexes: { by_email: "index" } }];
      const status = states.shift();
      return status ? [{ building: { status } }] : [];
    },
  });
  await expect(verifyReserve(db(["building", "ready"]))).resolves.toEqual({ tables: 1, indexes: 1 });
  await expect(verifyReserve(db(["error"]))).rejects.toThrow();
  await expect(verifyReserve(db([]))).rejects.toThrow();
  await expect(verifyReserve(db(["ready"], true))).rejects.toThrow();
});

test("备用池仅在开启配置的生产 SaaS 启用", () => {
  const original = env;
  try {
    overrideEnv({ NODE_ENV: "production", DEPLOYMENT_MODE: "saas", WORKSPACE_RESERVE_ENABLED: "on" });
    expect(reserveEnabled()).toBe(true);
    overrideEnv({ WORKSPACE_RESERVE_ENABLED: "off" });
    expect(reserveEnabled()).toBe(false);
    overrideEnv({ WORKSPACE_RESERVE_ENABLED: "on", DEPLOYMENT_MODE: "self-host" });
    expect(reserveEnabled()).toBe(false);
  } finally { overrideEnv(original); }
});

test("只保留最后一次同名覆盖，保留非覆盖语句", () => {
  const { access } = splitReserveTemplate([
    { version: 1, name: "a", sql: "DEFINE ACCESS OVERWRITE admin OLD;\nDEFINE ACCESS IF NOT EXISTS employee X;\n" },
    { version: 7, name: "b", sql: "DEFINE ACCESS OVERWRITE admin NEW;" },
  ]);
  expect(access).not.toContain("OLD");
  expect(access).toContain("admin NEW");
  expect(access).toContain("IF NOT EXISTS employee X");
});

test("新库批次保留独立运行时迁移、删除索引和未审核版本的边界", async () => {
  const { canBatchNewTemplate, installReserveTemplate } = await import("./reserve-template");
  const scripts = await loadTemplateScripts();
  const commits: number[] = [];
  const stop = new Error("reached runtime migration");
  await expect(installReserveTemplate({
    query: async () => { throw stop; },
  }, scripts, async (_sql, version) => { commits.push(version); }, async () => {})).rejects.toThrow(stop.message);
  expect(commits[0]).toBe(1);
  expect(commits.some((v, i) => v - (commits[i - 1] ?? 0) > 1)).toBe(true);
  for (const version of [1, 84, 104, 106, 107, 119, 122, 125, 126]) {
    expect(canBatchNewTemplate(scripts[version - 1]!)).toBe(false);
  }
  expect(canBatchNewTemplate(scripts[120]!)).toBe(true);
});
