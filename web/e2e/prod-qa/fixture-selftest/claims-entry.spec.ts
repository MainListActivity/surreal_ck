import { expect, test } from "@playwright/test";
import { databaseSdk } from "../helpers/claims-entry";

test("公开申报入口按分包路径识别 SDK，查询参数不影响判断", () => {
  expect(databaseSdk("https://example.invalid/assets/database-sdk-1ab_Z-z0.js?v=1")).toBe(true);
  expect(databaseSdk("https://example.invalid/assets/database-sdk.js")).toBe(true);
  expect(databaseSdk("https://example.invalid/assets/app.js?file=/database-sdk.js")).toBe(false);
});
