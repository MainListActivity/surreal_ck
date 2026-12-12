import type { ListWorkspacesResponse } from "@surreal-ck/shared/dto";

// 只给首次启动消费。预读不换票、不连库，切换账号或续期后必须重新查询。
export type InitialWorkspaces = () => Promise<ListWorkspacesResponse | undefined>;

export function readInitialWorkspaces(
  currentToken: () => string | null,
  request: (isCurrent: () => boolean) => Promise<ListWorkspacesResponse | undefined>,
): InitialWorkspaces | undefined {
  let token = currentToken();
  if (!token) return;
  const isCurrent = () => !!token && currentToken() === token;
  let pending: ReturnType<typeof request> | undefined = request(isCurrent).catch(() => undefined);
  return async () => {
    if (!pending) return;
    const result = pending;
    pending = undefined;
    try {
      if (!isCurrent()) return;
      const list = await result;
      return isCurrent() ? list : undefined;
    } finally {
      token = null;
    }
  };
}
