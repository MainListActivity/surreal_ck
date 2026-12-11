/**
 * dot 退回项②的真实行为测试（真实 sessionStorage 读写，非源码契约）：
 * 清理的读与删同空间、换号后迟到保存不重建旧草稿。
 */
import { beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
(globalThis as Record<string, unknown>).window = window;

beforeEach(() => window.sessionStorage.clear());

test("换号后迟到的保存不重建旧草稿；清理读写同一钉住空间", async () => {
  const { configureSessionDrafts, loadDrafts } = await import("./session-draft");
  const { saveMeetingPresence, clearMeetingPresenceDrafts, presencePinnedNamespace } = await import("./meeting-presence-draft");

  // 会话一：user-a 在 ws_a 入会——钉住空间写席位
  configureSessionDrafts("user-a", "ws_a");
  const pinned = "ckdraft.v1.user-a.ws_a";
  expect(presencePinnedNamespace(pinned)).toBe(pinned);
  expect(saveMeetingPresence(pinned, { code: "abc123", host: true, title: "" }, "/meeting")).toBe(true);
  expect(loadDrafts("meeting-presence", pinned).length).toBe(1);

  // 同会话切库：钉住空间失效（ws_b 是当前）——迟到的保存必须放弃
  configureSessionDrafts("user-a", "ws_b");
  expect(presencePinnedNamespace(pinned)).toBeNull();
  expect(saveMeetingPresence(pinned, { code: "abc123", host: true, title: "" }, "/meeting")).toBe(false);
  // 原空间草稿不被迟到保存重建/污染——仍恰好一条
  expect(loadDrafts("meeting-presence", pinned).length).toBe(1);

  // 清理：读与删同一钉住空间——清完原空间零残留；且不误伤新空间的同名条目
  configureSessionDrafts("user-a", "ws_a");
  expect(saveMeetingPresence(pinned, { code: "abc123", host: true, title: "" }, "/meeting")).toBe(true);
  clearMeetingPresenceDrafts(pinned);
  expect(loadDrafts("meeting-presence", pinned).length).toBe(0);

  // 换号（重置后配置新用户）：旧钉住空间彻底失效
  configureSessionDrafts("user-b", "ws_a");
  expect(presencePinnedNamespace(pinned)).toBeNull();
  expect(saveMeetingPresence(pinned, { code: "abc123", host: true, title: "" }, "/meeting")).toBe(false);
  expect(loadDrafts("meeting-presence", pinned).length).toBe(0);
  expect(loadDrafts("meeting-presence").length).toBe(0);
});
