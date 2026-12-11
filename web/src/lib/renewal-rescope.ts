/**
 * 续期重签 scope（P0 修复 2026-12-11）：静默续期换回的原始票只带 IdP
 * default-scope hook 的默认工作区 db/ac——当前工作区 ≠ 默认时会议/WSS 立刻
 * 403，直连写入有进错库的风险。本模块用原始票对当前工作区调
 * /api/session/switch-workspace 重签，db/ac 一致才允许落会话。
 *
 * 抽成独立模块：workspace-store 接线用，real-idp 端到端 harness 也跑这同一份代码。
 */
import type { RenewalRescopeResult } from "./auth";

function decodePayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0))),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 续期重签核心：rawAccessToken（原始续期票）→ 当前工作区 scope 票或失败。 */
export async function rescopeRenewedToken(input: {
  rawAccessToken: string;
  /** 当前工作区 db——没有工作区上下文时调用方应传 null 并落原始票（启动早期）。 */
  dbName: string | null;
  apiBase: string;
  fetchFn?: typeof fetch;
}): Promise<RenewalRescopeResult> {
  const { rawAccessToken, dbName, apiBase } = input;
  if (!dbName) return { kind: "not-needed" };
  const fetchFn = input.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${apiBase}/api/session/switch-workspace`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawAccessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ dbName }),
    });
  } catch {
    return { kind: "failed" };
  }
  if (!response.ok) return { kind: "failed" };
  const body = (await response.json().catch(() => null)) as
    | { accessToken?: unknown; expiresIn?: unknown }
    | null;
  const accessToken = typeof body?.accessToken === "string" ? body.accessToken : null;
  if (!accessToken) return { kind: "failed" };
  // 硬校验：db 必须与当前工作区完全一致、ac 必须存在——不一致绝不落盘。
  const claims = decodePayload(accessToken);
  if (claims?.db !== dbName) return { kind: "failed" };
  if (typeof claims?.ac !== "string" || claims.ac.length === 0) return { kind: "failed" };
  return {
    kind: "ok",
    accessToken,
    expiresIn: typeof body?.expiresIn === "number" ? body.expiresIn : null,
  };
}
