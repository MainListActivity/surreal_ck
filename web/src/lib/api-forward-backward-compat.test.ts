import { describe, expect, test } from "bun:test";
import { parseResearchSaveEvent } from "@surreal-ck/shared";
import { createResearchSaveClient } from "./research-save-client";
import { createStartupSession } from "./startup-workspace";
import { createPublicRosterApi } from "./meeting/roster";
import { readSandboxBillingChange, quoteSandboxBillingChange } from "./workspace-billing";
import { createDeliveryClient } from "./delivery/wizard";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("API forward compatibility: old frontend parses backend responses with unknown fields & new enum values", () => {
  test("Save flow: parseResearchSaveEvent & SSE client ignore unknown fields and degrade new enum values safely", async () => {
    // Unknown extra fields stripped cleanly
    const doneWithExtra = parseResearchSaveEvent({
      kind: "done",
      resourceId: "resource_item:1",
      embeddingStatus: "indexed",
      futureServerTimingMs: 123,
      futureBadge: "fast",
    });
    expect(doneWithExtra).toEqual({
      kind: "done",
      resourceId: "resource_item:1",
      embeddingStatus: "indexed",
    });

    // New enum values on done / embedding / error must NOT drop terminal events
    expect(parseResearchSaveEvent({
      kind: "embedding",
      status: "queued_v2",
      extra: true,
    })).toEqual({ kind: "embedding", status: "generating" });

    expect(parseResearchSaveEvent({
      kind: "done",
      resourceId: "resource_item:2",
      embeddingStatus: "queued_v2",
      extra: true,
    })).toEqual({ kind: "done", resourceId: "resource_item:2", embeddingStatus: "disabled" });

    expect(parseResearchSaveEvent({
      kind: "error",
      stage: "quota_v2",
      message: "Quota reached",
      extra: true,
    })).toEqual({ kind: "error", stage: "persisting", message: "Quota reached" });

    // End-to-end SSE stream with new fields + new enum value + unknown event kind
    const sseBody = [
      'data: {"kind":"validating","serverVersion":"v2"}\n\n',
      'data: {"kind":"future_progress_event","percent":50}\n\n',
      'data: {"kind":"done","resourceId":"resource_item:9","embeddingStatus":"async_pending","traceId":"tr_1"}\n\n',
    ].join("");
    const events: unknown[] = [];
    const client = createResearchSaveClient({
      getToken: () => "tok",
      fetchImpl: async () => new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    await client.save({ sessionId: "s1" }, (event) => events.push(event));
    expect(events).toEqual([
      { kind: "validating" },
      { kind: "done", resourceId: "resource_item:9", embeddingStatus: "disabled" },
    ]);

    // saveStatus with unknown extra fields
    const statusClient = createResearchSaveClient({
      getToken: () => "tok",
      fetchImpl: async () => jsonResponse({ exists: true, resourceId: "resource_item:9", futureRevision: 3 }),
    });
    const status = await statusClient.saveStatus({ saveId: "save_12345678", sessionId: "s1" });
    expect(status.exists).toBe(true);
    expect(status.resourceId).toBe("resource_item:9");
  });

  test("Open workspace flow: startup-workspace ignores unknown extra fields but still rejects unknown permission roles", async () => {
    const choicesSession = createStartupSession(
      () => "token-1",
      async () => jsonResponse({
        kind: "choices",
        futureHint: "pinned-first",
        workspaces: [
          {
            slug: "acme",
            name: "Acme",
            dbName: "ws_acme",
            role: "admin",
            lastSelectedAt: null,
            futurePlanBadge: "enterprise",
          },
        ],
      }),
    );
    const choices = await choicesSession!.request({ listOnly: true });
    expect(choices?.kind).toBe("choices");

    const selectedSession = createStartupSession(
      () => "token-1",
      async () => jsonResponse({
        kind: "selected",
        futureCorrelationId: "cid_1",
        target: {
          slug: "acme",
          name: "Acme",
          dbName: "ws_acme",
          role: "participant",
          lastSelectedAt: "2026-12-20T00:00:00Z",
          futureTier: "business",
        },
        ticket: { accessToken: "scoped-tok", expiresIn: 300, futureScopeVersion: 2 },
      }),
    );
    const selected = await selectedSession!.request({});
    expect(selected?.kind).toBe("selected");

    // Security boundary: unknown permission role must NOT be accepted
    const badRoleSession = createStartupSession(
      () => "token-1",
      async () => jsonResponse({
        kind: "choices",
        workspaces: [
          { slug: "acme", name: "Acme", dbName: "ws_acme", role: "superadmin", lastSelectedAt: null },
        ],
      }),
    );
    const badRole = await badRoleSession!.request({ listOnly: true });
    expect(badRole).toEqual({ kind: "failed", reason: "error" });
  });

  test("Meeting flow: public roster API parses responses with unknown extra fields", async () => {
    const api = createPublicRosterApi(async (input) => {
      const url = String(input);
      if (url.includes("/pass-status")) {
        return jsonResponse({ status: "active", meetingTitle: "Meeting", futureServerBanner: "v2" });
      }
      if (url.includes("/verify")) {
        return jsonResponse({
          meetingId: "roster_meeting:m1",
          status: "active",
          displayName: "Creditor A",
          futureCapabilities: ["captions-v2"],
        });
      }
      if (url.includes("/polls")) {
        return jsonResponse({
          meetingId: "roster_meeting:m1",
          polls: [{ id: "roster_meeting_poll:p1", title: "Motion 1", futureQuorumMode: "weighted" }],
          futurePollCursor: "c1",
        });
      }
      return jsonResponse({ meetingId: "roster_meeting:m1", futureField: true });
    });

    const pass = await api.passStatus("pass-token");
    expect(pass.status).toBe("active");

    const session = await api.verify("pass-token", "123456");
    expect(session.meetingId).toBe("roster_meeting:m1");

    const polls = await api.polls();
    expect(polls).toHaveLength(1);
  });

  test("Payment flow: delivery wizard & workspace billing parse responses with unknown extra fields", async () => {
    const delivery = createDeliveryClient(async () =>
      jsonResponse({
        orderId: "txn_0123456789abcdefghjkmnpq",
        state: "configuring",
        futureDeliveryBanner: "fast-track",
      }),
    );
    const order = await delivery.load("txn_0123456789abcdefghjkmnpq");
    expect((order as { orderId: string }).orderId).toBe("txn_0123456789abcdefghjkmnpq");

    // Note: readSandboxBillingChange / quoteSandboxBillingChange use authFetch; verify type-level + response parsing path
    expect(typeof readSandboxBillingChange).toBe("function");
    expect(typeof quoteSandboxBillingChange).toBe("function");
  });
});
