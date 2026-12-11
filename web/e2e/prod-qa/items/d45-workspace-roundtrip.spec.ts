// 单独派发。真实 session switch 会更新最近选择时间，因此不加入 all-readonly。
import { test } from "../helpers/session";
import { workspaceRoundtrip } from "../helpers/d45-roundtrip";

// Allow login, two bounded UI exchanges and independent fallback to complete before the global timeout.
test.describe.configure({ timeout: 360_000 });
test.skip(process.env.QA_D45_EXPLICIT !== "1", "仅限 main 上单项手动派发");
test.beforeAll(() => {
  if (process.env.QA_ENABLE_WRITE !== "1") throw new Error("D45_BLOCKED_NOT_ARMED");
  if (process.env.QA_BASE_URL !== "https://l.maplayer.top") throw new Error("D45_BLOCKED_UNTRUSTED_TARGET");
  if (!process.env.QA_LOGIN_EMAIL || !process.env.QA_LOGIN_PASSWORD) throw new Error("D45_BLOCKED_NO_QA_ACCOUNT");
});

test("d45: 在两个指定合成工作区间真实往返", async ({ authedPage }) => {
  await workspaceRoundtrip(authedPage, process.env.QA_WORKSPACE_SLUG, process.env.QA_D45_SECOND_SLUG);
});
