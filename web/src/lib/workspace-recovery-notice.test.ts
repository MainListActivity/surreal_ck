import { expect, test } from "bun:test";
import { createWorkspaceRecoveryNotice, WORKSPACE_RECONNECT_NOTICE_MS } from "./workspace-recovery-notice";

test("三秒内读写恢复不提示；较长的重连只提示一次", () => {
  let timer: (() => void) | undefined;
  const states: string[] = [];
  const notice = createWorkspaceRecoveryNotice((state) => states.push(state), (show, ms) => {
    expect(ms).toBe(WORKSPACE_RECONNECT_NOTICE_MS);
    timer = show;
    return () => { timer = undefined; };
  });
  notice.update("closing", "unverified");
  notice.update("open", "unverified");
  expect(states).toEqual(["quiet"]); // socket opens before write authority is confirmed
  notice.update("open", "writable");
  expect(timer).toBeUndefined();
  expect(states).toEqual(["quiet", "none"]);
  notice.update("closing", "unverified");
  notice.update("closing", "unverified");
  timer?.();
  notice.update("open", "writable");
  expect(states).toEqual(["quiet", "none", "quiet", "visible", "none"]);
  notice.update("closing", "unverified");
  notice.update("closed", "unverified");
  expect(timer).toBeUndefined();
});
