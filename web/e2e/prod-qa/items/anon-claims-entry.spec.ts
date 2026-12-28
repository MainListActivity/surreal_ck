import { test } from "@playwright/test";
import { probeClaimsEntry } from "../helpers/claims-entry";

test("申报入口弱网：合成失效链接的中英文提示，不加载数据库 SDK", async ({ browser }) => {
  test.setTimeout(180_000);
  await probeClaimsEntry(browser, "/claims/qa-acceptance/invalid-qa-probe", "invalid");
});
