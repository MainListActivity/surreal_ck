// 生产数据库网络/guest 能力只读探针（手动项）：只执行 RETURN/http::get，不写业务数据。
// 目标是组织控制的公网只读端点；证据不复制 token、响应体或用户内容。
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { Surreal } from "surrealdb";
import { qaEnv } from "../helpers/env";
import { test } from "../helpers/session";

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("QA access token 不是 JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const parsed = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("QA access token claims 形状错误");
  return parsed as Record<string, unknown>;
}

function trustedSurrealUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "wss:" || url.hostname !== "data.maplayer.top" || url.pathname !== "/rpc") {
    throw new Error("QA_SURREAL_URL 不是可信生产 SurrealDB /rpc 端点");
  }
  return url.toString();
}

function outcome(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180);
}

async function probeHttp(db: Surreal, target: string): Promise<{ control: string; http: string; detail?: string }> {
  let control = "error";
  let http = "error";
  let detail: string | undefined;
  try {
    const rows = await db.query<[unknown[]]>("RETURN 1;");
    control = rows[0]?.[0] === 1 ? "ok" : "unexpected";
  } catch (error) {
    detail = `control=${outcome(error)}`;
  }
  try {
    await db.query("RETURN http::get($url);", { url: target });
    http = "succeeded";
  } catch (error) {
    detail = `${detail ? `${detail};` : ""}http=${outcome(error)}`;
  }
  return { control, http, detail };
}

async function probeToken(surrealUrl: string, token: string, target: string, label: string) {
  const claims = decodeJwtPayload(token);
  const namespace = typeof claims.ns === "string" && claims.ns ? claims.ns : "main";
  const database = typeof claims.db === "string" ? claims.db : "";
  const db = new Surreal();
  try {
    await db.connect(surrealUrl, { reconnect: false });
    if (database) await db.use({ namespace, database });
    await db.authenticate(token);
    const probe = await probeHttp(db, target);
    return { label, access: String(claims.ac ?? ""), database, ...probe };
  } finally {
    await db.close().catch(() => undefined);
  }
}

test("net-capability-probe: 用户会话与 guest 的 http::get 只读探针", async ({ authedPage }, testInfo) => {
  test.setTimeout(180_000);
  const surrealUrl = trustedSurrealUrl(process.env.QA_SURREAL_URL || "wss://data.maplayer.top/rpc");
  const target = "https://api.github.com/repos/MainListActivity/surreal_ck";
  const results: Array<Record<string, unknown>> = [];

  let ownerToken = "";
  const tokenDeadline = Date.now() + 15_000;
  while (Date.now() < tokenDeadline) {
    const candidate = await authedPage.evaluate(() => sessionStorage.getItem("oidc.access_token"));
    if (candidate) {
      try {
        if (typeof decodeJwtPayload(candidate).db === "string") {
          ownerToken = candidate;
          break;
        }
      } catch {
        // 登录回跳早期可能还是未换票的 IdP token；继续等工作区连接完成。
      }
    }
    await authedPage.waitForTimeout(500);
  }
  if (!ownerToken) throw new Error("owner 登录后 15s 内未得到带 db claim 的 oidc.access_token");
  const ownerProbe = await probeToken(surrealUrl, ownerToken, target, "owner");
  results.push(ownerProbe);

  // participant 不使用另一套 QA 密码：同一主体经生产 collaboration-scope 端点在当前 workspace
  // 降为 participant RECORD token。这正覆盖用户关心的 participant RECORD 会话形态。
  const ownerDb = typeof ownerProbe.database === "string" ? ownerProbe.database : "";
  const collaboration = await fetch(`${qaEnv().baseUrl}/api/session/collaboration-scope`, {
    method: "POST",
    headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ dbName: ownerDb }),
  });
  if (!collaboration.ok) throw new Error(`collaboration-scope HTTP ${collaboration.status}`);
  const collaborationBody = await collaboration.json() as { accessToken?: unknown };
  if (typeof collaborationBody.accessToken !== "string") throw new Error("collaboration-scope 未返回 accessToken");
  results.push(await probeToken(surrealUrl, collaborationBody.accessToken, target, "participant"));

  const guest = new Surreal();
  try {
    await guest.connect(surrealUrl, { reconnect: false });
    results.push({ label: "guest", access: "guest", database: "", ...(await probeHttp(guest, target)) });
  } finally {
    await guest.close().catch(() => undefined);
  }

  const evidence = {
    check: "net-capability-probe",
    target,
    results,
    note: "只执行 RETURN 1 与 http::get；不记录 token、响应体或用户内容。target 是组织控制的公开仓库元数据端点。",
  };
  await writeFile(testInfo.outputPath("net-capability-probe-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.log(`NET_CAPABILITY_PROBE ${JSON.stringify(results)}`);

  for (const row of results) {
    if (row.skipped) continue;
    expect(row.control, `${String(row.label)} 控制查询应可用`).toBe("ok");
    expect(row.http, `${String(row.label)} http::get 不应可用`).toBe("error");
    expect(String(row.detail ?? ""), `${String(row.label)} http::get 应被编译/能力层禁用`).toContain("Remote HTTP request functions are not enabled");
  }
});
