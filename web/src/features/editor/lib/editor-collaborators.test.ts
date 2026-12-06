import { describe, expect, test } from "bun:test";
import {
  collaboratorInitial,
  collaboratorName,
  collaboratorRoleLabel,
  collaboratorTooltip,
  toEditorCollaborators,
} from "./editor-collaborators";

const member = (over: Partial<Parameters<typeof toEditorCollaborators>[0][number]> = {}) => ({
  id: "user:1",
  displayName: "张三",
  email: "zhang@example.com",
  isAdmin: false,
  pending: false,
  ...over,
});

describe("顶栏协作成员（JJI-023）", () => {
  test("只接受真实成员数据：空列表就是没有头像", () => {
    expect(toEditorCollaborators([])).toEqual([]);
  });

  test("成员带上角色含义，提示文案可读", () => {
    const collaborators = toEditorCollaborators([
      member({ id: "user:1", displayName: "张三", isAdmin: true }),
      member({ id: "user:2", displayName: "李四", isAdmin: false }),
      member({ id: "user:3", displayName: "王五", pending: true }),
    ]);

    expect(collaborators.map((item) => item.name)).toEqual(["李四", "王五", "张三"]);
    expect(collaborators.find((item) => item.id === "user:1")?.role).toBe("admin");
    expect(collaborators.find((item) => item.id === "user:2")?.role).toBe("member");
    expect(collaborators.find((item) => item.id === "user:3")?.role).toBe("member");
    expect(collaborators.find((item) => item.id === "user:3")?.pending).toBe(true);
    const pendingMember = collaborators.find((item) => item.id === "user:3")!;
    const adminMember = collaborators.find((item) => item.id === "user:1")!;
    expect(collaboratorTooltip(pendingMember)).toContain("待首次登录");
    expect(collaboratorTooltip(adminMember)).toContain("管理员");
  });

  test("没有显示名时退回邮箱，头像取首字符", () => {
    const collaborators = toEditorCollaborators([
      member({ displayName: null, email: "li@example.com" }),
    ]);
    expect(collaborators[0]!.name).toBe("li@example.com");
    expect(collaboratorInitial(collaborators[0]!.name)).toBe("l");
    expect(collaboratorInitial("")).toBe("?");
  });

  test("角色说明区分待首次登录", () => {
    expect(collaboratorRoleLabel(member({ pending: true }))).toBe("待首次登录");
    expect(collaboratorRoleLabel(member({ isAdmin: true }))).toBe("管理员");
    expect(collaboratorRoleLabel(member())).toBe("成员");
    expect(collaboratorName(member({ displayName: "  " }))).toBe("zhang@example.com");
  });
});
