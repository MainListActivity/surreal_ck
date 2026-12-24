import { describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { WORKSPACE_SCOPE_RECEIPT_V1 } from "../workspaces/w5-idp-receipt-adapter";
import type { SelectionAuthorityRequest } from "../workspaces/workspace-selection-receipts";
import { createWorkspaceSelectionReceiptRoutes } from "./workspace-selection-receipts";

const path = "/api/internal/idp/workspace-receipt-authority";
const auth = `Bearer ${env.IDP_HOOK_SECRET}`;
const protocolHeader = "X-Workspace-Scope-Receipt-Protocol";

function harness(hosted = true, revision: string | { revision: string; workspaceReadOnly: true } | null = "fixture-revision") {
  const fail = async () => { throw new Error("readiness must not touch workspace or signing state"); };
  const proof = mock(async (_input: SelectionAuthorityRequest) => revision);
  const ready = mock(fail);
  const app = new Hono<AppBindings>();
  app.onError(handleError);
  app.route("/", createWorkspaceSelectionReceiptRoutes({
    hosted, driver: { eligible: fail, prepare: fail, current: fail, proof },
    idp: { ready, exchange: fail }, verify: fail,
  }));
  function request(method: "GET" | "POST", authorization?: string, suffix = "", body?: unknown) {
    return app.request(path + suffix, {
      method,
      headers: {
        ...(authorization ? { authorization } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  return { request, proof, ready };
}

describe("W5 Origin authority endpoint", () => {
  test("the authenticated GET is hosted-only, selector-free and has no data or side effects", async () => {
    const h = harness();
    const response = await h.request("GET", auth);
    expect(response.status).toBe(204);
    expect(response.headers.get(protocolHeader)).toBe(WORKSPACE_SCOPE_RECEIPT_V1);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("");
    expect((await h.request("GET", auth, "?subject=fixture-user")).status).toBe(404);
    expect((await harness(false).request("GET", auth)).status).toBe(404);
    expect(h.proof).not.toHaveBeenCalled();
    expect(h.ready).not.toHaveBeenCalled();
  });

  test("GET and POST reject absent or wrong credentials with the same 401 before reading any data", async () => {
    const h = harness();
    for (const method of ["GET", "POST"] as const) {
      for (const credential of [undefined, "Bearer not-the-fixture-key", "Basic Zml4dHVyZQ=="]) {
        const r = await h.request(method, credential, method === "GET" ? "?subject=fixture-user" : "",
          method === "POST" ? { subject: "fixture-user", bogus: "untrusted" } : undefined);
        expect(r.status).toBe(401);
        expect(r.headers.get(protocolHeader)).toBeNull();
        expect(r.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await r.json()).toEqual({
          error: { code: "internal-hook-auth-invalid", message: "Invalid internal hook credentials" },
        });
      }
    }
    expect(h.proof).not.toHaveBeenCalled();
    expect(h.ready).not.toHaveBeenCalled();
  });

  test("the optional current administrator role is returned only with a trusted Viewer proof", async () => {
    const h = harness(true, { revision: "fixture-revision", workspaceReadOnly: true });
    const input: SelectionAuthorityRequest = {
      operationId: `${Date.now()}.${crypto.randomUUID()}`, subject: "fixture",
      database: "ws_fixture", role: "admin", sourceDigest: "A".repeat(43),
    };
    expect((await h.request("POST", undefined, "", input)).status).toBe(401);
    const result = await h.request("POST", auth, "", input);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ protocol: WORKSPACE_SCOPE_RECEIPT_V1,
      revision: "fixture-revision", workspace_read_only: true });
  });

  test("POST still asks for the exact current revision and returns only protocol and revision", async () => {
    const h = harness();
    const input: SelectionAuthorityRequest = {
      operationId: `${Date.now()}.${crypto.randomUUID()}`, subject: "fixture",
      database: "ws_fixture", role: "participant", sourceDigest: "A".repeat(43),
    };
    const good = await h.request("POST", auth, "", input);
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ protocol: WORKSPACE_SCOPE_RECEIPT_V1, revision: "fixture-revision" });
    expect(h.proof).toHaveBeenCalledTimes(1);
    expect(h.proof).toHaveBeenCalledWith(input);

    const revoked = harness(true, null);
    const refused = await revoked.request("POST", auth, "", input);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "current_authority_unproved" });
  });
});
