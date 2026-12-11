/**
 * 会议席位草稿的命名空间一致性（dot 复核口径 2026-12-11）：
 * 清理的读与删必须同一钉住空间；换号/重置后（钉住空间 ≠ 当前空间）
 * 迟到的保存不得重建旧草稿。纯函数实现——组件 effect 只负责调用时机。
 */
import { currentDraftNamespace, loadDrafts, removeDraft, saveDraft } from "./session-draft";

export interface MeetingPresencePayload {
  code: string;
  host: boolean;
  title: string;
}

/** 钉住空间仍有效（未被换号/重置作废）才返回它，否则 null。 */
export function presencePinnedNamespace(pinned: string | null): string | null {
  return pinned && pinned === currentDraftNamespace() ? pinned : null;
}

/** 保存在会席位——钉住空间失效即放弃（不重建旧草稿）。返回是否写入。 */
export function saveMeetingPresence(pinned: string | null, payload: MeetingPresencePayload, pagePath: string): boolean {
  const namespace = presencePinnedNamespace(pinned);
  if (!namespace) return false;
  saveDraft({
    kind: "meeting-presence",
    key: `room/${payload.code}`,
    label: `${payload.host ? "hosting" : "attending"}-meeting-${payload.code}`,
    value: payload,
    pagePath,
  }, namespace);
  return true;
}

/** 清理席位草稿——读与删同一钉住空间，不混用当前库。 */
export function clearMeetingPresenceDrafts(pinned: string | null): void {
  if (!pinned) return;
  for (const entry of loadDrafts("meeting-presence", pinned)) {
    removeDraft("meeting-presence", entry.key, pinned);
  }
}

/** 入会时的钉子决议：旧钉仍有效沿用；失效（离会已清/切库/换号）则重钉当前空间。
 * 返回 null 表示当前无命名空间（未配置）——不保存。 */
export function resolvePresencePin(pinned: string | null): string | null {
  return presencePinnedNamespace(pinned) ?? currentDraftNamespace();
}

/** 离会清钉——同组件二次入会必须按当时空间重新钉住（dot 口径②）。 */
export function resetPresencePin(): null {
  return null;
}
