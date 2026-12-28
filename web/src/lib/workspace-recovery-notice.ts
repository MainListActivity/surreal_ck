import type { ConnectionState } from "./workspace-store";
import type { WorkspaceWriteStatus } from "./workspace-write-state";

export const WORKSPACE_RECONNECT_NOTICE_MS = 3_000;
export type WorkspaceRecoveryNotice = "none" | "quiet" | "visible";

/** Keep an already-open workspace mounted; short interruptions have no banner. */
export function createWorkspaceRecoveryNotice(
  publish: (state: WorkspaceRecoveryNotice) => void,
  schedule = (show: () => void, ms: number) => {
    const timer = setTimeout(show, ms);
    return () => clearTimeout(timer);
  },
) {
  let cancel: (() => void) | undefined;
  let state: WorkspaceRecoveryNotice = "none";
  function set(next: WorkspaceRecoveryNotice) {
    if (state === next) return;
    state = next;
    publish(next);
  }
  function reset() {
    cancel?.();
    cancel = undefined;
    set("none");
  }
  return {
    reset,
    update(connection: ConnectionState, write: WorkspaceWriteStatus) {
      if (connection === "closing") {
        if (state !== "none") return;
        set("quiet");
        cancel = schedule(() => {
          cancel = undefined;
          set("visible");
        }, WORKSPACE_RECONNECT_NOTICE_MS);
      } else if (connection === "closed" || write === "writable" || write === "lapsed" || write === "upgrading") {
        reset();
      }
      // A new socket alone is not proof that the workspace can save again.
    },
  };
}
