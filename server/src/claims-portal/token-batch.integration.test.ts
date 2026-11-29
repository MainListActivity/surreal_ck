import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";
import { HttpError } from "../http-error";
import { ClaimsPortalService } from "./service";

const binary = process.env.SURREAL_BINARY;
const forkTest = test.skipIf(!binary);
const database = "ws_claims_batch";
const rosterIds = ["creditor_roster:enterprise", "creditor_roster:person"];

let processHandle: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;
const clients: Surreal[] = [];

beforeAll(async () => {
  if (!binary) return;
  port = 19000 + Math.floor(Math.random() * 1000);
  processHandle = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "root", "--pass", "root", "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((res) => res.ok, () => false)) return;
    await Bun.sleep(50);
  }
  throw new Error("SurrealDB fork 未能启动");
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  processHandle?.kill();
});

async function workspace(quota?: string) {
  const root = new Surreal();
  clients.push(root);
  await root.connect(`ws://127.0.0.1:${port}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace: "main",
    database,
  });
  await root.query(`REMOVE DATABASE IF EXISTS ${database}; DEFINE DATABASE ${database};`).collect();
  await root.use({ namespace: "main", database });
  for (const script of await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:1/jwks" })) {
    await root.query(script.sql).collect();
  }
  for (const pack of await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] })) {
    await root.query(pack.sql).collect();
  }
  if (quota) await root.query(quota).collect();
  await root.query(`CREATE creditor_roster:enterprise SET name = "企业甲", identity_code = "91110000", subject_type = "enterprise";
    CREATE creditor_roster:person SET name = "张三", identity_code = "110101", subject_type = "person";`).collect();
  return root;
}

function service(root: Surreal, beforeTransaction?: () => Promise<void>) {
  return new ClaimsPortalService({
    getSession: async () => {
      const session = await root.forkSession();
      await session.use({ namespace: "main", database });
      return {
        query: async (sql: string, vars?: Record<string, unknown>) => {
          if (beforeTransaction && sql.includes("BEGIN TRANSACTION")) await beforeTransaction();
          return session.query(sql, vars).collect();
        },
      };
    },
    resolveWorkspace: async () => ({ dbName: database }),
    getPepper: () => "test-claims-portal-pepper-32bytes-min!!",
  });
}

async function counts(root: Surreal) {
  const [rows] = await root.query<[[number, number, number]]>(
    `RETURN [
      count(SELECT id FROM claim_access_token),
      count(SELECT id FROM claim_access_token WHERE status = "active"),
      count(SELECT id FROM claim_portal_audit)
    ]`,
  ).collect();
  return rows;
}

const batch = (svc: ClaimsPortalService) =>
  svc.mintTokenBatch({ workspaceDb: database, slug: "case", rosterIds, createdBy: "admin" });

describe("公司 SurrealDB fork：批量签发（JJI-013）", () => {
  forkTest("企业与个人批量签发成功；重签作废旧链接且每个名册仅一条有效链接；单条签发仍成功", async () => {
    const root = await workspace();
    const svc = service(root);
    const first = await batch(svc);
    expect(first.map((row) => row.name)).toEqual(["企业甲", "张三"]);
    expect(await counts(root)).toEqual([2, 2, 2]);
    await batch(svc);
    expect(await counts(root)).toEqual([4, 2, 6]);
    const single = await svc.mintToken({ workspaceDb: database, slug: "case", rosterId: rosterIds[0]!, createdBy: "admin" });
    expect(single.status).toBe("active");
    expect(await counts(root)).toEqual([5, 2, 8]);
  });

  forkTest("配置原生配额规则时批量签发仍成功", async () => {
    const root = await workspace(
      `DEFINE QUOTA ON DATABASE ${database} RULE \`tokens\` FOR RECORD MATCH EXACT claim_access_token LIMIT 100;`,
    );
    expect(await batch(service(root))).toHaveLength(2);
    expect(await counts(root)).toEqual([2, 2, 2]);
  });

  forkTest("token 配额不足 → 409 claims-token-quota，未写入任何 token/audit", async () => {
    const root = await workspace(
      `DEFINE QUOTA ON DATABASE ${database} RULE \`tokens\` FOR RECORD MATCH EXACT claim_access_token LIMIT 1;`,
    );
    const error = await batch(service(root)).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 409, code: "claims-token-quota" });
    expect(await counts(root)).toEqual([0, 0, 0]);
  });

  forkTest("事务内审计配额超限 → 409 且整批原子回滚", async () => {
    const root = await workspace(
      `DEFINE QUOTA ON DATABASE ${database} RULE \`audit\` FOR RECORD MATCH EXACT claim_portal_audit LIMIT 1;`,
    );
    const error = await batch(service(root)).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 409, code: "claims-token-quota" });
    expect(await counts(root)).toEqual([0, 0, 0]);
  });

  forkTest("事务执行前名册被删除 → 404 claims-roster-not-found，整批原子回滚", async () => {
    const root = await workspace();
    const svc = service(root, async () => {
      await root.query("DELETE creditor_roster:person").collect();
    });
    const error = await batch(svc).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 404, code: "claims-roster-not-found" });
    expect(await counts(root)).toEqual([0, 0, 0]);
  });
});
