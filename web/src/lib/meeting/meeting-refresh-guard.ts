/**
 * 会议页的刷新保护，复用既有两套机制，不另造：
 * - 更新提示栏的刷新按钮只认 document 上的 [data-refresh-busy="true"]（lib/runtime-update.ts 的 requestRefresh），
 *   会议页在「会议进行中或转写进行中」时于根元素挂 data-refresh-busy="true"。
 * - 关闭或刷新页面时，只要还有没写入的会议记录，就注册 beforeunload 让浏览器弹出离开确认；写完即注销。
 * 多个会议组件可能同时挂载，按来源登记，任一来源仍有未写入记录就保持提醒。
 */

export const MEETING_REFRESH_BUSY_SELECTOR = '[data-refresh-busy="true"]';

/** 根元素的 data-refresh-busy 取值：进行中为 "true"，否则 undefined（属性不输出）。 */
export function refreshBusyAttribute(active: boolean): "true" | undefined {
  return active ? "true" : undefined;
}

export type LeaveGuardTarget = Pick<Window, "addEventListener" | "removeEventListener">;

type BeforeUnloadLike = { preventDefault(): void; returnValue?: unknown };

const sources = new Map<symbol, { target: LeaveGuardTarget; pending: boolean }>();
const listening = new Map<LeaveGuardTarget, (event: BeforeUnloadLike) => void>();

function anyPending(target: LeaveGuardTarget): boolean {
  for (const source of sources.values()) if (source.target === target && source.pending) return true;
  return false;
}

function onBeforeUnload(event: BeforeUnloadLike): void {
  // 浏览器只认 preventDefault 与非空 returnValue，提示文案由浏览器自带，不能自定义。
  event.preventDefault();
  event.returnValue = "";
}

function sync(target: LeaveGuardTarget): void {
  const needed = anyPending(target);
  const handler = listening.get(target);
  if (needed && !handler) {
    const listener = (event: BeforeUnloadLike) => onBeforeUnload(event);
    target.addEventListener("beforeunload", listener as EventListener);
    listening.set(target, listener);
  } else if (!needed && handler) {
    target.removeEventListener("beforeunload", handler as EventListener);
    listening.delete(target);
  }
}

export type MeetingLeaveGuard = {
  /** 登记本组件是否还有没写入的会议记录。 */
  set(pending: boolean): void;
  /** 组件卸载时调用：撤销本组件的登记。 */
  dispose(): void;
};

export function createMeetingLeaveGuard(target: LeaveGuardTarget = window): MeetingLeaveGuard {
  const key = Symbol("meeting-leave-guard");
  sources.set(key, { target, pending: false });
  return {
    set(pending: boolean) {
      const source = sources.get(key);
      if (!source) return;
      source.pending = pending;
      sync(target);
    },
    dispose() {
      if (!sources.delete(key)) return;
      sync(target);
    },
  };
}

/** 仅供测试：当前是否已为该窗口注册离开提醒。 */
export function leaveGuardListening(target: LeaveGuardTarget = window): boolean {
  return listening.has(target);
}
