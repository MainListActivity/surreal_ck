import { expect, test } from "bun:test";
import { claimsPortalTabSession } from "./claims-portal-session";

function tabStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test("核验凭据只在原标签页和原申报链接恢复，失效清理不影响其他链接", () => {
  const storage = tabStorage();
  const independentStorage = tabStorage();
  const link = () => claimsPortalTabSession("case-a", "link-a", () => storage);
  const otherLink = claimsPortalTabSession("case-a", "link-b", () => storage);
  const otherCase = claimsPortalTabSession("case-b", "link-a", () => storage);
  const otherTab = claimsPortalTabSession("case-a", "link-a", () => independentStorage);
  expect(link().read()).toBeNull();
  link().save("fixture-session-a");
  expect(link().read()).toBe("fixture-session-a");
  expect(otherTab.read()).toBeNull();
  expect(otherLink.read()).toBeNull();
  expect(otherCase.read()).toBeNull();
  otherLink.save("fixture-session-b");
  link().clear();
  expect(link().read()).toBeNull();
  expect(otherLink.read()).toBe("fixture-session-b");
});

test("浏览器禁用会话存储时，读取、写入与清理都可正常返回", () => {
  const session = claimsPortalTabSession("case", "link", () => { throw new Error("storage disabled"); });
  expect(session.read()).toBeNull();
  expect(() => session.save("fixture-session")).not.toThrow();
  expect(() => session.clear()).not.toThrow();
});
