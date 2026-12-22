import { describe, expect, test } from "bun:test";
import {
  retentionDecision,
  type RetentionEvidence,
} from "./hosted-attachment-retention";

const DAY = 86_400_000;
const END = Date.parse("2027-01-01T04:00:00Z");
const eligible: RetentionEvidence = {
  origin: "hosted",
  ending: "verified-hosted-exit",
  endedAt: END,
  exportHandoffVerified: true,
  hasActiveOrScheduledSubscription: false,
  legalHold: false,
  isolatedAt: null,
  manifestVerified: false,
  accessClosed: false,
};

describe("托管附件留存双时钟", () => {
  test("实际结束起 30 天可导出；之后才能进入隔离", () => {
    expect(retentionDecision(eligible, END + 30 * DAY - 1)).toEqual({
      kind: "export-window", deadline: END + 30 * DAY,
    });
    expect(retentionDecision(eligible, END + 30 * DAY)).toEqual({ kind: "isolate" });
    expect(retentionDecision(eligible, END + 60 * DAY)).toEqual({ kind: "isolate" });
  });

  test("隔离必须真实关闭访问、持久保全清单；迟启动不能从计划日倒算", () => {
    const isolatedAt = END + 35 * DAY;
    const state = { ...eligible, isolatedAt, manifestVerified: true, accessClosed: true };
    expect(retentionDecision(state, END + 60 * DAY)).toEqual({
      kind: "isolation-window", deadline: END + 65 * DAY,
    });
    expect(retentionDecision(state, END + 65 * DAY)).toEqual({ kind: "finalize" });
    expect(retentionDecision({ ...state, manifestVerified: null }, END + 70 * DAY)).toEqual({
      kind: "blocked", reason: "isolation-unverified",
    });
    expect(retentionDecision({ ...state, accessClosed: false }, END + 70 * DAY)).toEqual({
      kind: "blocked", reason: "isolation-unverified",
    });
  });

  test("数据查不到、不完整，或时钟自相矛盾，一律不删", () => {
    const state = { ...eligible, isolatedAt: END + 30 * DAY, manifestVerified: true, accessClosed: true };
    const now = END + 70 * DAY;
    expect(retentionDecision({ ...state, legalHold: null }, now)).toEqual({ kind: "blocked", reason: "hold-unverified" });
    expect(retentionDecision({ ...state, hasActiveOrScheduledSubscription: null }, now)).toEqual({
      kind: "blocked", reason: "subscription-unverified",
    });
    expect(retentionDecision({ ...state, exportHandoffVerified: null }, now)).toEqual({
      kind: "blocked", reason: "handoff-unverified",
    });
    expect(retentionDecision({ ...state, isolatedAt: END + 20 * DAY }, now)).toEqual({
      kind: "blocked", reason: "invalid-timeline",
    });
    expect(retentionDecision({ ...state, isolatedAt: now + 1 }, now)).toEqual({
      kind: "blocked", reason: "invalid-timeline",
    });
  });

  test("最终删前新保全或新订阅必须优先；其他业务结束态均不触发", () => {
    const state = { ...eligible, isolatedAt: END + 30 * DAY, manifestVerified: true, accessClosed: true };
    const now = END + 70 * DAY;
    expect(retentionDecision({ ...state, legalHold: true }, now)).toEqual({ kind: "blocked", reason: "legal-hold" });
    expect(retentionDecision({ ...state, hasActiveOrScheduledSubscription: true }, now)).toEqual({
      kind: "blocked", reason: "subscription-open",
    });
    for (const ending of ["trial-ended", "past-due", "paused", "trash", null] as const) {
      expect(retentionDecision({ ...state, ending }, now)).toEqual({ kind: "outside-policy" });
    }
    for (const origin of ["test-kit", "self-hosted", null] as const) {
      expect(retentionDecision({ ...state, origin }, now)).toEqual({ kind: "outside-policy" });
    }
  });
});
