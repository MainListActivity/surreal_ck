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

test("交互回归②：离会清钉后同组件切库二次入会（明确新入会）——新席位按当下空间保存", async () => {
  const { configureSessionDrafts, loadDrafts, currentDraftNamespace } = await import("./session-draft");
  const { saveMeetingPresence, clearMeetingPresenceDrafts } = await import("./meeting-presence-draft");

  // 第一次入会（ws_a）——新入会绑定
  configureSessionDrafts("user-a", "ws_a");
  let inRoom = false;
  let pin: string | null = null;
  if (!inRoom) pin = currentDraftNamespace(); // 组件新入会绑定语义
  inRoom = true;
  expect(saveMeetingPresence(pin, { code: "room1", host: true, title: "" }, "/meeting")).toBe(true);

  // 离会：清理+清钉+复位（模拟组件行为）
  clearMeetingPresenceDrafts(pin);
  pin = null;
  inRoom = false;

  // 切库到 ws_b，二次入会（明确新入会）——重新绑定当下空间
  configureSessionDrafts("user-a", "ws_b");
  if (!inRoom) pin = currentDraftNamespace();
  inRoom = true;
  expect(saveMeetingPresence(pin, { code: "room2", host: false, title: "" }, "/meeting")).toBe(true);
  const entries = loadDrafts("meeting-presence", pin);
  expect(entries.length).toBe(1);
  expect((entries[0].value as { code: string }).code).toBe("room2");
});

test("同实例换号回归：会中切账号，迟到房间更新沿旧钉被拒、绝不重绑到新账号", async () => {
  const { configureSessionDrafts, loadDrafts, currentDraftNamespace } = await import("./session-draft");
  const { saveMeetingPresence, presencePinnedNamespace } = await import("./meeting-presence-draft");

  // user-a 入会——绑定 user-a/ws_a
  configureSessionDrafts("user-a", "ws_a");
  let inRoom = false;
  let pin: string | null = null;
  if (!inRoom) pin = currentDraftNamespace();
  inRoom = true;
  expect(saveMeetingPresence(pin, { code: "room1", host: true, title: "" }, "/meeting")).toBe(true);
  expect(loadDrafts("meeting-presence", pin).length).toBe(1);

  // 会中切账号：命名空间换成 user-b——pin 不变更（不重绑）
  configureSessionDrafts("user-b", "ws_a");
  // 迟到的房间状态更新：沿旧钉保存必须被拒，且不得写入 user-b 空间
  expect(presencePinnedNamespace(pin)).toBeNull();
  expect(saveMeetingPresence(pin, { code: "room1", host: true, title: "" }, "/meeting")).toBe(false);
  expect(loadDrafts("meeting-presence").length).toBe(0); // user-b 空间零污染
  expect(pin).not.toBe(currentDraftNamespace()); // 钉子未被重绑

  // 换回原账号（同实例！）：旧钉重新有效——保存恢复，证明拒绝来自「失效」而非「清钉」
  configureSessionDrafts("user-a", "ws_a");
  expect(presencePinnedNamespace(pin)).toBe(pin);
});

test("交互回归③：大厅未钉钉时忽略按当前空间真删草稿——不是只藏卡", async () => {
  const { configureSessionDrafts, saveDraft, loadDrafts, currentDraftNamespace } = await import("./session-draft");
  const { clearMeetingPresenceDrafts } = await import("./meeting-presence-draft");

  // 上一会话遗留：当前空间里有席位草稿，大厅还没钉任何钉子
  configureSessionDrafts("user-a", "ws_a");
  saveDraft({ kind: "meeting-presence", key: "room/old99", label: "l", value: { code: "old99", host: false, title: "" }, pagePath: "/meeting" });
  expect(loadDrafts("meeting-presence").length).toBe(1);

  // 「忽略」按当前空间清理（discard 的正确实现）——草稿必须真消失
  clearMeetingPresenceDrafts(currentDraftNamespace());
  expect(loadDrafts("meeting-presence").length).toBe(0);

  // 对照：若误用未钉的钉子（null）清理——什么都不删，草稿还在（旧 bug 形态）
  saveDraft({ kind: "meeting-presence", key: "room/old99", label: "l", value: { code: "old99", host: false, title: "" }, pagePath: "/meeting" });
  clearMeetingPresenceDrafts(null);
  expect(loadDrafts("meeting-presence").length).toBe(1);
});
