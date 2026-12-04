import { expect, test } from "bun:test";
import { get } from "svelte/store";
import { OidcExpiredError } from "../api";
import { errorCatalog, localizedError } from "./errors";
import { errorsEn } from "./errors.en";
import { errorsZh } from "./errors.zh";
import { locale, selectLocale } from "./locale";

const en = { language: "en", messages: errorsEn } as const;
const zh = { language: "zh", messages: errorsZh } as const;

test("已知错误码显示英文行动提示；中文保留服务端原文", () => {
  const failure = { error: { code: "workspace-name-invalid", message: "name must be 1-80 characters", details: "internal detail" } };
  expect(localizedError(failure, "renameWorkspace", en)).toBe("Enter a workspace name between 1 and 80 characters.");
  expect(localizedError(failure, "renameWorkspace", zh)).toBe("name must be 1-80 characters");
  expect(localizedError({ code: "quota_exceeded" }, "createWorkbook", en)).toBe(errorsEn.codes.quota_exceeded);
  const quota = { kind: "Quota", details: { code: "quota_exceeded", retryable: false, details: {} } };
  expect(localizedError({ cause: quota }, "createWorkbook", en)).toBe(errorsEn.codes.quota_exceeded);
  expect(localizedError(new OidcExpiredError(401, "internal detail"), "listWorkspaces", en)).toBe(errorsEn.codes["oidc-expired"]);
});

test("未知错误不向英文用户暴露异常和诊断详情，按操作回退", () => {
  const failure = new Error("内部数据库诊断详情");
  expect(localizedError(failure, "createWorkbook", en)).toBe(errorsEn.fallbacks.createWorkbook);
  expect(localizedError(failure, "importWorkbook", en)).toBe(errorsEn.fallbacks.importWorkbook);
  expect(localizedError(failure, "createWorkbook", zh)).toBe(failure.message);
  expect(localizedError({ error: { code: "internal", message: failure.message } }, "loadSettings", en)).toBe(errorsEn.fallbacks.loadSettings);
  expect(localizedError({ error: { code: "toString" } }, "login", en)).toBe(errorsEn.fallbacks.login);
});

test("空错误、空文案和不带中文原文的错误按操作回退", () => {
  expect(localizedError(null, "login", zh)).toBe(errorsZh.fallbacks.login);
  expect(localizedError(null, "login", en)).toBe(errorsEn.fallbacks.login);
  expect(localizedError({ error: { code: "member-not-found", message: " " } }, "removeMember", zh)).toBe(errorsZh.fallbacks.removeMember);
});

test("错误目录默认用中文，切换英文后加载对应字典", async () => {
  const initial = get(locale);
  const values: string[] = [];
  const { promise, resolve } = Promise.withResolvers<void>();
  selectLocale("zh");
  const unsubscribe = errorCatalog.subscribe((scope) => {
    values.push(localizedError(null, "login", scope));
    if (scope.language === "en") resolve();
  });
  try {
    selectLocale("en");
    await promise;
    expect(values[0]).toBe(errorsZh.fallbacks.login);
    expect(values.at(-1)).toBe(errorsEn.fallbacks.login);
  } finally {
    unsubscribe();
    selectLocale(initial);
  }
});
