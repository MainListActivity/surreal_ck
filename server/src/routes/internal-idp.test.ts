import { describe, expect, test } from "bun:test";
import { createApp } from "../app";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { env } from "../env";

function createWorkspaceScopeStub(result: Awaited<ReturnType<WorkspaceScopeModule["getDefaultScope"]>>): WorkspaceScopeModule {
  return {
    async getDefaultScope() {
      return result;
    },
    async listWorkspaces() {
      return [];
    },
    async hasCurrentAdminScope() { return false; },
    async resolveCollaborationScope() {
      return { kind: "forbidden" };
    },
    async switchWorkspace() {
      return { kind: "forbidden" };
    },
  };
}

describe("IdP default scope hook", () => {
  test("returns a flat SurrealDB token scope for an existing workspace member", async () => {
    const app = createApp({
      workspaceScope: createWorkspaceScopeStub({
        kind: "scope",
        scope: { db: "ws_recent", ac: "admin" },
        canCreateWorkspace: false,
      }),
    });

    const response = await app.fetch(
      new Request("http://localhost/api/internal/idp/default-scope?subject=user-123", {
        headers: { authorization: `Bearer ${env.IDP_HOOK_SECRET}` },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      db: "ws_recent",
      ac: "admin",
      can_create_workspace: false,
    });
  });

  test("only an explicitly selected read-only administrator gets the claim-hook marker", async () => {
    const app = createApp({ workspaceScope: createWorkspaceScopeStub({ kind: "scope",
      scope: { db: "ws_recent", ac: "admin", workspaceReadOnly: true, viewerPolicy: true }, canCreateWorkspace: false }) });
    const reply = await app.fetch(new Request("http://localhost/api/internal/idp/default-scope?subject=user-fixture", {
      headers: { authorization: `Bearer ${env.IDP_HOOK_SECRET}` },
    }));
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ db: "ws_recent", ac: "admin", can_create_workspace: false, workspace_read_only: true });
  });

  test("onboarding reply carries only the application capability", async () => {
    const app = createApp({
      workspaceScope: createWorkspaceScopeStub({
        kind: "onboarding",
        canCreateWorkspace: true,
      }),
    });

    const response = await app.fetch(
      new Request("http://localhost/api/internal/idp/default-scope?subject=admin-1", {
        headers: { authorization: `Bearer ${env.IDP_HOOK_SECRET}` },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      can_create_workspace: true,
    });
  });

  test("returns login-denied when the subject has no active workspace", async () => {
    const app = createApp({
      workspaceScope: createWorkspaceScopeStub({
        kind: "login-denied",
        reason: "no-workspace",
      }),
    });

    const response = await app.fetch(
      new Request("http://localhost/api/internal/idp/default-scope?subject=user-404", {
        headers: { authorization: `Bearer ${env.IDP_HOOK_SECRET}` },
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "login-denied" },
    });
  });
});
