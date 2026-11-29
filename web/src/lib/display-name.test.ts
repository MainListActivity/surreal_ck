import { describe, expect, test } from "bun:test";
import { currentUserDisplayName, deriveDisplayName, editableDisplayName } from "./display-name";

describe("JJI-022 显示名", () => {
  test("默认名优先采用 OIDC display_name 和 name，随后使用工作区显示名", () => {
    const user = { email: "ada@example.test", oidcDisplayName: " 艾达 ", name: "Ada", displayName: "同事艾达" };

    expect(deriveDisplayName(user)).toBe("艾达");
    expect(deriveDisplayName({ ...user, oidcDisplayName: " " })).toBe("Ada");
    expect(deriveDisplayName({ ...user, oidcDisplayName: "", name: " " })).toBe("同事艾达");
  });

  test("邮箱占位值只使用邮箱前缀，缺失邮箱时使用简洁称呼", () => {
    const user = { email: "Ada.Example@example.test", displayName: " ADA.EXAMPLE@EXAMPLE.TEST " };

    expect(editableDisplayName(user.displayName)).toBe("");
    expect(deriveDisplayName({ ...user, oidcDisplayName: "Ada <Ada.Example@example.test>", name: user.email })).toBe("Ada.Example");
    expect(deriveDisplayName({ displayName: "someone@example.test", email: null }, "你")).toBe("你");
    expect(deriveDisplayName({ email: "@example.test" }, "我")).toBe("我");
  });

  test("保存的工作区昵称覆盖默认名，清空后恢复 OIDC 名称", () => {
    const user = { email: "ada@example.test", oidcDisplayName: "艾达", displayName: "ada@example.test" };

    expect(currentUserDisplayName(user)).toBe("艾达");
    expect(currentUserDisplayName({ ...user, displayName: " 数据分析员 " })).toBe("数据分析员");
    expect(currentUserDisplayName({ ...user, displayName: null })).toBe("艾达");
  });
});
