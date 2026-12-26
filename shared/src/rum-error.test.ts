import { describe, expect, test } from "bun:test";
import { createWorkspaceEntryFailureChannel, type WorkspaceEntryFailureCategory } from "./rum-error-core.js";
import {
  RUM_ERROR_ALLOWED_PAYLOAD_KEYS,
  rumErrorBeaconSchema,
  scrubErrorText,
  scrubFrame,
  topFrame,
} from "./rum-error.js";

describe("rum-error 隐私契约", () => {
  test("scrubErrorText 去邮箱", () => {
    expect(scrubErrorText("user tomas.yang51@gmail.com failed")).toBe("user [email] failed");
  });
  test("scrubErrorText 去 JWT", () => {
    const jwt = "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
    expect(scrubErrorText(`token ${jwt} expired`)).toBe("token [token] expired");
  });
  test("scrubErrorText 去 UUID 与长 hex", () => {
    expect(scrubErrorText("ws 512918fd-20fb-4c64-acfa-b3ea5efa4642 gone")).toBe("ws [id] gone");
    expect(scrubErrorText("hash ed4b52969ffce1ddd4e84861e3f13873e158243c")).toBe("hash [hex]");
  });
  test("scrubErrorText 去长数字 ID 与查询串", () => {
    expect(scrubErrorText("row 12345678 missing")).toBe("row [n] missing");
    expect(scrubErrorText("GET /api/x?token=abc&y=1 failed")).toBe("GET /api/x? failed");
  });
  test("scrubErrorText 短数字与语义词保留", () => {
    expect(scrubErrorText("timeout after 3000 ms")).toBe("timeout after 3000 ms");
  });
  test("scrubFrame 只保留文件名:行:列", () => {
    expect(scrubFrame("https://l.maplayer.top/assets/index-abc123.js?t=1:42:1337")).toBe("assets/index-abc123.js:42:1337");
    expect(scrubFrame("at chrome-extension://xyz/foo.js:1:1")).toBeUndefined();
  });
  test("topFrame 取首个应用帧", () => {
    const stack = "Error: x\n    at Object.<anonymous> (https://l.maplayer.top/assets/app-1.js:10:20)\n    at https://l.maplayer.top/assets/vendor-2.js:5:6";
    expect(topFrame(stack)).toBe("assets/app-1.js:10:20");
  });
  test("schema 拒绝多余字段（strict）", () => {
    const ok = rumErrorBeaconSchema.safeParse({ v: 1, k: "error", msg: "x", p: "/app", l: "zh" });
    expect(ok.success).toBe(true);
    const bad = rumErrorBeaconSchema.safeParse({ v: 1, k: "error", msg: "x", p: "/app", l: "zh", user: "evil" });
    expect(bad.success).toBe(false);
    const bad2 = rumErrorBeaconSchema.safeParse({ v: 1, k: "error", msg: "x", p: "/app", l: "zh", ip: "1.2.3.4" });
    expect(bad2.success).toBe(false);
  });
  test("schema 拒绝非法 kind 与空消息", () => {
    expect(rumErrorBeaconSchema.safeParse({ v: 1, k: "cookie", msg: "x", p: "/a", l: "zh" }).success).toBe(false);
    expect(rumErrorBeaconSchema.safeParse({ v: 1, k: "error", msg: "", p: "/a", l: "zh" }).success).toBe(false);
  });
  test("payload 键全集锁定", () => {
    expect([...RUM_ERROR_ALLOWED_PAYLOAD_KEYS].sort()).toEqual(["fr", "k", "l", "msg", "p", "r", "v"]);
  });
  test("脱敏后 payload 无禁止内容（端到端样本）", () => {
    const dirty = 'signin failed for admin@example.com with eyJaaaaaaaabbbbbb.ccccccccddddddd.eeeeffff token at /rpc?key=secret123 row 99887766';
    const clean = scrubErrorText(dirty);
    expect(clean).not.toContain("admin@example.com");
    expect(clean).not.toContain("eyJaaaaaaaabbbbbb");
    expect(clean).not.toContain("secret123");
    expect(clean).not.toContain("99887766");
  });
});

test("workspace entry channel buffers only approved categories, with a bounded queue", () => {
  const channel = createWorkspaceEntryFailureChannel();
  const received: WorkspaceEntryFailureCategory[] = [];
  channel.publish("fixture-private-diagnostic-marker" as WorkspaceEntryFailureCategory);
  for (let i = 0; i < 10; i++) channel.publish("transport");
  channel.install(category => received.push(category));
  expect(received).toEqual(Array(8).fill("transport"));
  channel.publish("authentication");
  channel.publish("arbitrary-error" as WorkspaceEntryFailureCategory);
  expect(received).toEqual([...Array(8).fill("transport"), "authentication"]);
});
