import { describe, expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { readStartupTarget } from "./startup-session";

/** 新页面可能附带的无害字段，以及角色、用户、权限、租户类字段。 */
const extras: Array<Record<string, unknown>> = [
  { futureHint: "v2" },
  { role: "owner" },
  { roles: ["admin"] },
  { userId: "other-user" },
  { subject: "other-subject" },
  { permissions: ["*"] },
  { isAdmin: true },
  { tenantId: "other-tenant" },
  { workspaceRole: "admin" },
  { db: "ws_other", ac: "admin", ns: "other" },
  {
    futureHint: "v2", role: "owner", roles: ["admin"], userId: "other-user", subject: "other-subject",
    permissions: ["*"], isAdmin: true, tenantId: "other-tenant", workspaceRole: "admin",
  },
];

const known: Array<Record<string, unknown>> = [
  {},
  { workspaceSlug: "alpha" },
  { listOnly: true },
  { recheckSlug: "beta" },
];

describe("readStartupTarget ignores unknown request fields", () => {
  test("extra fields never change the parsed target of the three whitelisted fields", () => {
    for (const base of known) {
      const expected = readStartupTarget({ ...base });
      for (const extra of extras) {
        expect(readStartupTarget({ ...base, ...extra })).toEqual(expected);
        expect(Object.keys(readStartupTarget({ ...base, ...extra })).every(key => ["workspaceSlug", "listOnly", "recheckSlug"].includes(key))).toBe(true);
      }
    }
    expect(readStartupTarget({ subject: "other-subject", role: "owner" })).toEqual({});
  });

  test("invalid types or values on the three known fields are still rejected, with or without extras", () => {
    const invalid = [
      { workspaceSlug: "" }, { workspaceSlug: null }, { workspaceSlug: 1 }, { workspaceSlug: "bad slug" }, { workspaceSlug: "-lead" },
      { listOnly: false }, { listOnly: 1 }, { listOnly: "true" }, { listOnly: true, workspaceSlug: "alpha" },
      { recheckSlug: "" }, { recheckSlug: null }, { recheckSlug: 7 }, { recheckSlug: "bad slug" },
      { recheckSlug: "beta", listOnly: true }, { recheckSlug: "beta", workspaceSlug: "beta" },
    ];
    for (const bad of invalid) {
      for (const extra of [{}, ...extras]) {
        let thrown: unknown;
        try { readStartupTarget({ ...bad, ...extra }); } catch (error) { thrown = error; }
        expect(thrown).toBeInstanceOf(HttpError);
        expect((thrown as HttpError).status).toBe(400);
        expect((thrown as HttpError).code).toBe("workspace-startup-target-invalid");
      }
    }
  });

  test("non-object bodies are still rejected", () => {
    for (const bad of [null, undefined, [], ["alpha"], "alpha", 1, true]) {
      expect(() => readStartupTarget(bad)).toThrow(HttpError);
    }
  });
});
