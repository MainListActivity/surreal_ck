import { expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { evidenceAbandonReason, guardEvidenceWorkspace } from "./evidence-abandon";
import type { EvidenceJob } from "./evidence-jobs";

const job: EvidenceJob = { kind: "roster", workspace: "ws_abc", meeting: "m", room: "r", actor: "a", at: "2026-11-26T08:00:00.000Z" };
const unavailable = new HttpError(503, "meeting-roster-gateway-unavailable", "会议数据库会话暂不可用");

test("会议或名册已删除：放弃，且不必再查工作区", async () => {
  let looked = false;
  const check = evidenceAbandonReason(async () => { looked = true; return true; });
  expect(await check(job, new HttpError(404, "meeting-roster-not-found", "没有找到会议或名册记录"))).toBe("meeting-not-found");
  expect(looked).toBeFalse();
});

test("工作区索引确认库已删除：放弃", async () => {
  expect(await evidenceAbandonReason(async () => false)(job, unavailable)).toBe("workspace-deleted");
});

test("工作区仍存在：按临时失败继续重试", async () => {
  expect(await evidenceAbandonReason(async () => true)(job, unavailable)).toBeNull();
});

test("工作区查询本身失败：向上抛出，由任务队列按临时失败处理", async () => {
  const check = evidenceAbandonReason(async () => { throw new Error("system db timeout"); });
  await expect(check(job, unavailable)).rejects.toThrow("system db timeout");
});

test("封存前先核对工作区，不存在或索引异常均不打开业务库", async () => {
  let opened = 0;
  const finalize = async () => { opened++; };
  await expect(guardEvidenceWorkspace(async () => false, finalize)(job)).rejects.toThrow("workspace-deleted");
  await expect(guardEvidenceWorkspace(async () => { throw new Error("timeout"); }, finalize)(job)).rejects.toThrow("timeout");
  expect(opened).toBe(0);
  await guardEvidenceWorkspace(async () => true, finalize)(job);
  expect(opened).toBe(1);
});
