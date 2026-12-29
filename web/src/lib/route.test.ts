import { describe, expect, test } from "bun:test";
import { creditorAnnouncementsPath } from "@surreal-ck/shared/creditor-announcements";
import { observerPortalPath } from "@surreal-ck/shared/observer-portal";
import { creditorApiUrl } from "./creditor-announcements-api";
import {
  billingQuotaPath,
  claimsPortalPath,
  contentReaderPath,
  editorPath,
  opsQuotaPath,
  isPublicRoute,
  parseRoute,
  workspacePath,
} from "./route";

describe("parseRoute", () => {
  test("auth 路由", () => {
    expect(parseRoute("/auth/login")).toEqual({ kind: "login" });
    expect(parseRoute("/auth/callback")).toEqual({ kind: "callback" });
  });

  test("根路径与未知路径落 home", () => {
    expect(parseRoute("/")).toEqual({ kind: "home" });
    expect(parseRoute("/whatever")).toEqual({ kind: "home" });
  });

  test("债权人公告有独立公开路径，保留编码后的工作区 slug", () => {
    const path = creditorAnnouncementsPath("case 2026");
    expect(path).toBe("/announcements/case%202026");
    expect(parseRoute(path)).toEqual({ kind: "public-announcements", slug: "case 2026" });
    expect(parseRoute("/announcements/case/extra")).toEqual({ kind: "home" });
  });

  test("公告与申报接口兼容开发代理基址和源站基址", () => {
    const path = "/api/public/announcements/case-a";
    expect(creditorApiUrl(path, "/api")).toBe(path);
    expect(creditorApiUrl(path, "https://app.example.test/")).toBe(`https://app.example.test${path}`);
  });

  test("聚合看板路由与债权申报隔离，查看令牌仅在 fragment", () => {
    const url = new URL(observerPortalPath("case a", "fixture-token"), "https://app.example.test");
    expect(parseRoute(url.pathname)).toEqual({ kind: "observer-portal", slug: "case a" });
    expect(url.hash).toBe("#fixture-token");
    expect(parseRoute("/observer/case-a/fixture-token")).toEqual({ kind: "home" });
  });

  test("独立配额运营与计费账户路由不依赖 workspace slug", () => {
    expect(parseRoute("/ops")).toEqual({ kind: "ops" });
    expect(parseRoute("/ops/quota")).toEqual({ kind: "ops" });
    expect(parseRoute("/billing/team%20acme/quota")).toEqual({
      kind: "billing-quota",
      accountKey: "team acme",
    });
    expect(opsQuotaPath()).toBe("/ops");
    expect(billingQuotaPath("team acme")).toBe(
      "/billing/team%20acme/quota",
    );
  });

  test("直购认领在独立路由可打开，无需预先选定工作区", () => {
    expect(parseRoute("/billing/claim")).toEqual({ kind: "billing-claim" });
    expect(parseRoute("/billing/claim/")).toEqual({ kind: "billing-claim" });
    expect(parseRoute("/billing/claim/quota")).toEqual({ kind: "billing-quota", accountKey: "claim" });
  });

  test("workspace 首页与子页面", () => {
    expect(parseRoute("/w/acme")).toEqual({ kind: "workspace", slug: "acme", page: "home" });
    expect(parseRoute("/w/acme/docs")).toEqual({ kind: "workspace", slug: "acme", page: "docs" });
    expect(parseRoute("/w/acme/content")).toEqual({ kind: "workspace", slug: "acme", page: "content" });
    expect(parseRoute("/w/acme/case")).toEqual({ kind: "workspace", slug: "acme", page: "case" });
    expect(parseRoute("/w/acme/templates")).toEqual({
      kind: "workspace",
      slug: "acme",
      page: "templates",
    });
    expect(parseRoute("/w/acme/dashboard")).toEqual({
      kind: "workspace",
      slug: "acme",
      page: "dashboard",
    });
    expect(parseRoute("/w/acme/admin")).toEqual({ kind: "workspace", slug: "acme", page: "admin" });
    expect(parseRoute("/w/acme/admin-console")).toEqual({
      kind: "workspace",
      slug: "acme",
      page: "admin-console",
    });
    expect(parseRoute("/w/acme/settings")).toEqual({
      kind: "workspace",
      slug: "acme",
      page: "settings",
    });
    expect(parseRoute("/w/acme/trash")).toEqual({ kind: "workspace", slug: "acme", page: "trash" });
  });

  test("已知内容指针进入独立阅读路由", () => {
    const path = contentReaderPath("my space", "case/2026:1");
    expect(path).toBe("/w/my%20space/content/case%2F2026%3A1");
    expect(parseRoute(path)).toEqual({ kind: "content-reader", slug: "my space", publicId: "case/2026:1" });
  });

  test("未知 workspace 子页面退回 home 页面（不丢 slug）", () => {
    expect(parseRoute("/w/acme/nope")).toEqual({ kind: "workspace", slug: "acme", page: "home" });
    // /w/:slug/wb 不完整时不当 editor，退回 workspace home
    expect(parseRoute("/w/acme/wb")).toEqual({ kind: "workspace", slug: "acme", page: "home" });
  });


  test("升级探测路由只接受 UUID 形 ID", () => {
    expect(parseRoute("/maintenance/verify/550e8400-e29b-41d4-a716-446655440000")).toEqual({
      kind: "upgrade-probe",
      upgradeId: "550e8400-e29b-41d4-a716-446655440000",
    });
    expect(parseRoute("/maintenance/verify/not-an-upgrade")).toEqual({ kind: "home" });
  });

  test("公开表单占位页", () => {
    expect(parseRoute("/form")).toEqual({ kind: "form" });
    expect(parseRoute("/form-success")).toEqual({ kind: "form-success" });
    expect(parseRoute("/discover")).toEqual({ kind: "discover" });
  });

  test("债权人令牌填报公开路由", () => {
    expect(parseRoute("/claims/case-a/tok_abc")).toEqual({
      kind: "claims-portal",
      slug: "case-a",
      token: "tok_abc",
    });
    const path = claimsPortalPath("my case", "t/1");
    expect(path).toBe("/claims/my%20case/t%2F1");
    expect(parseRoute(path)).toEqual({
      kind: "claims-portal",
      slug: "my case",
      token: "t/1",
    });
  });

  test("workbook 路由（默认 sheet）", () => {
    expect(parseRoute("/w/acme/wb/workbook:wb1")).toEqual({
      kind: "editor",
      slug: "acme",
      workbookId: "workbook:wb1",
      sheetId: null,
    });
  });

  test("workbook 路由（指定 sheet）", () => {
    expect(parseRoute("/w/acme/wb/workbook:wb1/sheet/sheet:s2")).toEqual({
      kind: "editor",
      slug: "acme",
      workbookId: "workbook:wb1",
      sheetId: "sheet:s2",
    });
  });

  test("解码 percent-encoded 段（RecordId 含冒号等）", () => {
    const route = parseRoute("/w/my%20space/wb/workbook%3Awb1/sheet/sheet%3As2");
    expect(route).toEqual({
      kind: "editor",
      slug: "my space",
      workbookId: "workbook:wb1",
      sheetId: "sheet:s2",
    });
  });

  test("sheet 段不完整时退回默认 sheet", () => {
    expect(parseRoute("/w/acme/wb/workbook:wb1/sheet")).toEqual({
      kind: "editor",
      slug: "acme",
      workbookId: "workbook:wb1",
      sheetId: null,
    });
  });
});

describe("isPublicRoute", () => {
  test("登录、公开表单、发现页与债权人公开路由无需会话", () => {
    for (const path of ["/auth/login", "/auth/callback", "/form", "/form-success", "/discover", "/claims/case-a/token", "/announcements/case-a", "/observer/case-a"]) {
      expect(isPublicRoute(parseRoute(path))).toBe(true);
    }
  });

  test("首页与工作区、运营、计费路由需要先判断会话", () => {
    for (const path of ["/", "/w/acme", "/ops", "/billing/team/quota", "/billing/claim"]) {
      expect(isPublicRoute(parseRoute(path))).toBe(false);
    }
  });
});


describe("editorPath", () => {
  test("无 sheet", () => {
    expect(editorPath("acme", "workbook:wb1")).toBe("/w/acme/wb/workbook%3Awb1");
  });

  test("带 sheet", () => {
    expect(editorPath("acme", "workbook:wb1", "sheet:s2")).toBe(
      "/w/acme/wb/workbook%3Awb1/sheet/sheet%3As2",
    );
  });

  test("parseRoute(editorPath(...)) 往返一致", () => {
    const p = editorPath("my space", "workbook:wb1", "sheet:s2");
    expect(parseRoute(p)).toEqual({
      kind: "editor",
      slug: "my space",
      workbookId: "workbook:wb1",
      sheetId: "sheet:s2",
    });
  });
});

describe("workspacePath", () => {
  test("首页省略 page", () => {
    expect(workspacePath("acme")).toBe("/w/acme");
    expect(workspacePath("acme", "home")).toBe("/w/acme");
  });

  test("子页面拼接", () => {
    expect(workspacePath("acme", "docs")).toBe("/w/acme/docs");
    expect(workspacePath("acme", "admin-console")).toBe("/w/acme/admin-console");
    expect(workspacePath("acme", "settings")).toBe("/w/acme/settings");
  });

  test("slug 做 percent-encode", () => {
    expect(workspacePath("my space", "admin")).toBe("/w/my%20space/admin");
  });

  test("parseRoute(workspacePath(...)) 往返一致", () => {
    expect(parseRoute(workspacePath("my space", "dashboard"))).toEqual({
      kind: "workspace",
      slug: "my space",
      page: "dashboard",
    });
  });
});


test("contacts stays inside the authenticated workspace route", () => {
  expect(parseRoute(workspacePath("my space", "contacts"))).toEqual({ kind: "workspace", slug: "my space", page: "contacts" });
  expect(isPublicRoute(parseRoute("/w/example/contacts"))).toBe(false);
});
