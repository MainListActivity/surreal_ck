import { expect, mock, test } from "bun:test";
import { consumeLoginConnectionIntent, LOGIN_CONNECTION_PREWARM_KEY, prewarmLoginConnection } from "./login-connection-prewarm";

test("explicit login static prewarm intent is consumed once; embedded callback leaves it alone", () => {
  let value: string | null = "1";
  const storage = mock(() => ({
    getItem(key: string) { expect(key).toBe(LOGIN_CONNECTION_PREWARM_KEY); return value; },
    removeItem(key: string) { expect(key).toBe(LOGIN_CONNECTION_PREWARM_KEY); value = null; },
  }));
  expect(consumeLoginConnectionIntent(false, storage)).toBeFalse();
  expect(storage).not.toHaveBeenCalled();
  expect(consumeLoginConnectionIntent(true, storage)).toBeTrue();
  expect(consumeLoginConnectionIntent(true, storage)).toBeFalse();
});

test("unavailable storage never starts prewarming or breaks login", () => {
  expect(consumeLoginConnectionIntent(true, () => { throw new Error("fixture storage unavailable"); })).toBeFalse();
  expect(consumeLoginConnectionIntent(true, () => ({
    getItem() { return "unrecognized"; },
    removeItem() {},
  }))).toBeFalse();
});

test("connection warming requests only unique hashed same-origin JS, low priority, no cross-navigation keepalive", () => {
  const request = mock(async () => { throw new Error("fixture static file unavailable"); });
  prewarmLoginConnection("assets/one-1234abcd.js assets/one-1234abcd.js assets/two-abcd1234.js https://example.invalid/asset.js assets/../unrelated.js assets/three-abcd1234.css assets/four-abcd1234.js?x=1", request as unknown as typeof fetch);
  expect(request.mock.calls).toEqual([
    ["/assets/one-1234abcd.js", { priority: "low" }],
    ["/assets/two-abcd1234.js", { priority: "low" }],
  ]);
});
