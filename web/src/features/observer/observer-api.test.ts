import { expect, spyOn, test } from "bun:test";
import { OBSERVER_ACCESS_LOCKED } from "@surreal-ck/shared/observer-portal";
import { observerEn } from "../../lib/i18n/observer.en";
import { observerZh } from "../../lib/i18n/observer.zh";
import { observerAccessError, openObserverSession } from "./observer-api";

test("看板仅在收到可信锁定响应时显示约需等待的分钟数", async () => {
  const locked = (retryAfterSeconds: unknown) => Response.json({
    error: { code: OBSERVER_ACCESS_LOCKED, details: { retryAfterSeconds } },
  }, { status: 429 });
  const fetcher = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(locked(1750))
    .mockResolvedValueOnce(locked(10))
    .mockResolvedValueOnce(locked("1800"))
    .mockResolvedValueOnce(Response.json({ error: { code: "public-rate-limited" } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "observer-access-denied" } }, { status: 401 }));
  try {
    const open = () => openObserverSession("case-fixture", "fixture", "code", new AbortController().signal)
      .catch(observerAccessError);
    expect(await open()).toEqual({ retryMinutes: 30 });
    expect(await open()).toEqual({ retryMinutes: 1 });
    expect(await open()).toBe("rateLimited");
    expect(await open()).toBe("rateLimited");
    expect(await open()).toBe("denied");
    expect(observerZh.locked(30)).toContain("访问已暂时锁定。请约 30 分钟后重试");
    expect(observerEn.locked(30)).toContain("temporarily locked. Try again in about 30 minutes");
    expect(observerEn.locked(1)).toEndWith("in about 1 minute.");
  } finally {
    fetcher.mockRestore();
  }
});
