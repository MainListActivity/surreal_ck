/**
 * 进程内 run 注册表：记录每个 router workflow run 的 owner 与短期 stream token。
 *
 * - POST /api/chat 启动 run 时 `register()` 一条记录并 mint streamToken（TTL 5 分钟）。
 * - 簇 D1-05 的 WS endpoint 用 `resolveStreamToken()` 校验 token 指向的 runId 与调用者归属，
 *   再从 RunBus 取事件（RunBus 在 05 落地，本注册表只管 owner + token 生命周期）。
 *
 * MVP 单进程内存即可；多副本时改外部存储（不在 D1-04 范围）。
 */

import type { ChatLatency } from "./chat-latency";

export const STREAM_TOKEN_TTL_MS = 5 * 60 * 1000;

type RunOwner = {
  ownerSubject: string;
  ownerDatabase?: string;
  /** 与共享续跑窗口对应。仅在分段后的本地流已就绪时记录。 */
  resume?: { fence: string; suspendKey?: string };
  authorize?: () => Promise<void>;
  latency?: ChatLatency;
};

export type RunRecord = RunOwner & {
  runId: string;
  streamToken: string;
  expiresAt: number;
  retainUntil: number;
};

type StreamOwner = Pick<RunOwner, "ownerSubject" | "ownerDatabase">;

export type RunRegistry = {
  /** 只断本进程正在交付的流，不取消任务、不改额度或令牌。 */
  watchStream(owner: StreamOwner, close: () => void): () => void;
  disconnectMember(dbName: string, subject: string): void;
  /** 注册一个新 run；返回 mint 出的 streamToken。 */
  register(input: RunOwner & { runId: string }): { streamToken: string };
  /** 按 runId 取记录（resume / owner 校验用）；不存在或已过期返回 undefined。 */
  get(runId: string): RunRecord | undefined;
  /** WS 握手：streamToken + runId 同时匹配且未过期才返回记录。 */
  resolveStreamToken(input: { runId: string; streamToken: string }): RunRecord | undefined;
};

export function createRunRegistry(now: () => number = Date.now): RunRegistry {
  const runs = new Map<string, RunRecord>();
  const active = new Set<StreamOwner & { close: () => void }>();

  function live(record: RunRecord | undefined): RunRecord | undefined {
    if (!record) return undefined;
    if (record.expiresAt <= now()) {
      return undefined;
    }
    return record;
  }

  return {
    watchStream({ownerDatabase, ownerSubject}, close) {
      const stream = {ownerDatabase, ownerSubject, close};
      active.add(stream);
      return () => { active.delete(stream); };
    },
    disconnectMember(dbName, subject) {
      for (const stream of active) {
        if (stream.ownerDatabase !== dbName || stream.ownerSubject !== subject) continue;
        active.delete(stream);
        try { stream.close(); } catch { /* 已拆除订阅；关闭失败不阻塞其他连接或索引同步。 */ }
      }
    },
    register(input) {
      const streamToken = crypto.randomUUID().replace(/-/g, "");
      runs.set(input.runId, { ...input, streamToken, expiresAt: now() + STREAM_TOKEN_TTL_MS, retainUntil: now() + 10 * 60_000 });
      return { streamToken };
    },

    get(runId) {
      const record = runs.get(runId);
      if (record && record.retainUntil > now()) return record;
      runs.delete(runId);
      return undefined;
    },

    resolveStreamToken({ runId, streamToken }) {
      const record = live(runs.get(runId));
      if (!record || record.streamToken !== streamToken) return undefined;
      return record;
    },
  };
}
