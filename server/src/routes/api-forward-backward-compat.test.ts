import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  deliveryBindRequest,
  deliveryConfigureRequest,
  deliveryConsent,
  deliveryLicensePayment,
  deliveryRecoverRequest,
} from "@surreal-ck/shared/delivery-order";
import { validateResearchSaveRequest } from "@surreal-ck/shared";
import { employeeOfflineBallotSchema, rosterVotingSettingsSchema } from "@surreal-ck/shared/roster-meeting-voting";
import { sandboxChangeRequest } from "../billing/paddle-subscription-change-plan";
import { sandboxChangeConfirm } from "../billing/paddle-subscription-change";
import { archiveConfigSchema } from "../meeting/roster-archive";
import { castVoteSchema, openPollSchema } from "../meeting/roster-votes";
import type { RosterMeetingService } from "../meeting/roster";
import type { PrivateMeetingSfu } from "../meeting/sfu";
import { handleError } from "../middleware/error";
import { selectionReceiptTarget } from "../workspaces/workspace-selection-receipts";
import { createMeetingRosterRoutes } from "./meeting-roster";
import { createMeetingSfuRoutes } from "./meeting-sfu";
import { createSessionRoutes } from "./session";

const site = "https://meeting.test";

describe("API backward compatibility: old backend ignores unknown fields on main flows", () => {
  test("Save flow: research save accepts unknown extra fields in request, draft, evidence, and structuredPayload", () => {
    const base = {
      sessionId: "rs-compat-1",
      saveId: "save_compat_0001",
      futureClientVersion: "2.0.0",
      draft: {
        resourceType: "web_article",
        title: "Forward compat test",
        summary: "Summary text",
        sourceUrl: "https://example.com/article",
        sourceTitle: "Example",
        futureDraftHint: "ignored",
        evidence: [
          {
            text: "Quoted paragraph",
            capturedAt: "2026-12-20T00:00:00.000Z",
            order: 0,
            futureEvidenceMeta: 42,
          },
        ],
        structuredPayload: {
          author: "Alice",
          siteName: "Example",
          futureReadingMinutes: 5,
        },
      },
    };
    const parsed = validateResearchSaveRequest(base);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.request.sessionId).toBe("rs-compat-1");
      expect("futureClientVersion" in parsed.request).toBe(false);
    }

    const noteParsed = validateResearchSaveRequest({
      sessionId: "rs-compat-2",
      draft: {
        resourceType: "generic_note",
        title: "Note",
        summary: "Note summary",
        evidence: [{ text: "Snippet", capturedAt: "2026-12-20T00:00:00.000Z", order: 0 }],
        structuredPayload: { futureNoteTag: "v2" },
      },
    });
    expect(noteParsed.ok).toBe(true);
  });

  test("Meeting flow (roster): endpoints ignore unknown extra fields while preserving field validation", async () => {
    const calls: Array<{ op: string; payload: unknown }> = [];
    const stubService = {
      assertEnabled: () => {},
      resolveWorkspace: async () => ({ dbName: "ws_fixture" }),
      events: { subscribe: () => () => {} },
      create: async (_db: unknown, _subject: string, body: unknown) => {
        calls.push({ op: "create", payload: body });
        return { id: "roster_meeting:m1" };
      },
      verify: async (body: unknown) => {
        calls.push({ op: "verify", payload: body });
        return {
          cookie: "signed-cookie",
          maxAgeSec: 600,
          slot: "0123456789ab",
          session: { meetingId: "roster_meeting:m1", status: "active" },
        };
      },
      credentials: async (_cookie: unknown, consent: boolean) => {
        calls.push({ op: "credentials", payload: { consent } });
        return { meetingId: "roster_meeting:m1", token: "tok", url: "wss://sfu.test" };
      },
      vote: async (_cookie: unknown, _poll: string, body: unknown) => {
        calls.push({ op: "vote", payload: body });
        return { meetingId: "roster_meeting:m1", choice: "yes" };
      },
      submitStatement: async (_cookie: unknown, body: unknown) => {
        calls.push({ op: "statement", payload: body });
        return { meetingId: "roster_meeting:m1", statement: { id: "st:1" } };
      },
      moderation: async (_actor: unknown, _meeting: string, body: unknown) => {
        calls.push({ op: "moderation", payload: body });
        return { locked: true };
      },
      openPoll: async (_actor: unknown, _meeting: string, body: unknown) => {
        calls.push({ op: "openPoll", payload: body });
        return { id: "roster_meeting_poll:p1" };
      },
      bindArchive: async (_dbName: string, _db: unknown, _meeting: string, body: unknown) => {
        calls.push({ op: "bindArchive", payload: body });
        return { bound: true };
      },
      provisionArchive: async (_dbName: string, _db: unknown, _meeting: string, weightField: unknown, language: unknown) => {
        calls.push({ op: "provisionArchive", payload: { weightField, language } });
        return { provisioned: true };
      },
    } as unknown as RosterMeetingService;

    const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
      workspaceScope: { async hasCurrentAdminScope() { return true; } },
      openCallerSession: async () => ({ query: async () => [[]], close: async () => {} } as never),
      service: stubService,
      origin: site,
      requireUser: () => async (c, next) => {
        c.set("user", {
          subject: "host-1",
          rawToken: "tok",
          raw: { db: "ws_fixture", ac: "admin", exp: Date.now() / 1000 + 600 },
        });
        await next();
      },
    }));

    const postJson = (path: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", origin: site, ...extraHeaders },
        body: JSON.stringify(body),
      });

    // 0. Security boundary: creditor identity verification (/verify) stays strict
    const verifyRes = await postJson("/api/meeting/roster/verify", {
      pass: "fixture." + "a".repeat(43),
      code: "123456",
      unexpectedIdentityField: "spoof",
    });
    expect(verifyRes.status).toBe(401);

    // 1. Create roster meeting with extra field
    const createRes = await postJson("/api/workspaces/fixture/roster-meetings", {
      title: "Creditor Meeting #1",
      scheduled_at: "2026-12-20T10:00:00Z",
      sheet_id: "sheet:roster_1",
      futureLayoutMode: "grid-v2",
    });
    expect(createRes.status).toBe(201);
    expect("futureLayoutMode" in (calls.find((c) => c.op === "create")?.payload as Record<string, unknown>)).toBe(false);

    // 2. Creditor credentials with consent + extra field
    const credRes = await postJson("/api/meeting/roster/credentials", {
      consent: true,
      futureCodecHint: "av1",
    });
    expect(credRes.status).toBe(200);
    expect(calls.find((c) => c.op === "credentials")?.payload).toEqual({ consent: true });

    // 3. Creditor vote with extra field
    const voteRes = await postJson("/api/meeting/roster/polls/roster_meeting_poll:p1/vote", {
      option: "approve",
      note: "Agreed",
      futureClientTimestamp: 1766200000,
    });
    expect(voteRes.status).toBe(200);
    expect("futureClientTimestamp" in (calls.find((c) => c.op === "vote")?.payload as Record<string, unknown>)).toBe(false);

    // 4. Creditor statement with extra field
    const stmtRes = await postJson("/api/meeting/roster/statements", {
      kind: "question",
      content: "When will distribution begin?",
      futureLanguage: "zh-CN",
    });
    expect(stmtRes.status).toBe(201);

    // 5. Host moderation with extra field
    const modRes = await postJson("/api/workspaces/fixture/roster-meetings/roster_meeting:m1/moderation", {
      action: "lock",
      locked: true,
      futureReason: "agenda-complete",
    });
    expect(modRes.status).toBe(200);

    // 6. Host open poll with extra field on poll and option
    const pollRes = await postJson("/api/workspaces/fixture/roster-meetings/roster_meeting:m1/polls", {
      title: "Approve plan",
      options: [
        { key: "yes", label: "Approve", futureColor: "green" },
        { key: "no", label: "Reject", futureColor: "red" },
      ],
      allowChange: true,
      deadline: "2026-12-20T12:00:00Z",
      futureQuorumHint: 0.5,
    });
    expect(pollRes.status).toBe(201);

    // 7. Archive config PUT and POST with extra fields
    const putArchive = await app.request("/api/workspaces/fixture/roster-meetings/roster_meeting:m1/archive-config", {
      method: "PUT",
      headers: { "content-type": "application/json", origin: site },
      body: JSON.stringify({
        attendanceSheet: "sheet:att_1",
        voteSheet: "sheet:vote_1",
        futureArchiveFormat: "v2",
      }),
    });
    expect(putArchive.status).toBe(200);

    const postArchive = await postJson("/api/workspaces/fixture/roster-meetings/roster_meeting:m1/archive-config", {
      language: "zh",
      futureAutoExport: true,
    });
    expect(postArchive.status).toBe(200);

    // Direct schema checks for openPollSchema, castVoteSchema, archiveConfigSchema
    expect(openPollSchema.safeParse({
      title: "Vote",
      options: [{ key: "a", label: "A", extra: 1 }, { key: "b", label: "B" }],
      allowChange: false,
      deadline: "2026-12-20T12:00:00Z",
      extraTop: true,
    }).success).toBe(true);
    expect(castVoteSchema.safeParse({ option: "a", extra: "x" }).success).toBe(true);
    expect(archiveConfigSchema.safeParse({ attendanceSheet: "sheet:1", voteSheet: "sheet:2", extra: "x" }).success).toBe(true);
  });

  test("Meeting flow (SFU): room creation & credentials ignore unknown fields, while invitation keeps strict role/identity check", async () => {
    const roomId = "b0541aaa-933f-4d81-a9c6-beb120444349";
    let receivedConsent: boolean | undefined;
    const stubSfu = {
      create: async () => ({ id: roomId, mode: "daily", seats: 4 }),
      participants: async () => [],
      credentials: async (_actor: unknown, _room: string, consent: boolean) => {
        receivedConsent = consent;
        return { url: "wss://sfu.test", token: "tok", expiresAt: "2026-12-20T12:00:00Z" };
      },
      invite: async () => ({ invited: true }),
    } as unknown as PrivateMeetingSfu;

    const app = new Hono().onError(handleError).route("/", createMeetingSfuRoutes({
      service: stubSfu,
      checkTokenActivity: async () => ({ active: true }),
      config: {
        NODE_ENV: "test",
        MEETING_SFU_PRIVATE_URL: "http://127.0.0.1:18780",
        MEETING_SFU_SIGNAL_URL: "http://127.0.0.1:18783",
        MEETING_SFU_APP_ORIGIN: site,
        MEETING_SFU_KEY: "k",
        MEETING_SFU_SECRET: "s".repeat(32),
        MEETING_SFU_MAX_SEATS: 30,
      },
      workspaceScope: {
        async hasCurrentAdminScope() { return true; },
        async resolveCollaborationScope({ dbName }) {
          return { kind: "participant", scope: { ac: "participant", db: dbName! } };
        },
      },
      requireUser: () => async (c, next) => {
        c.set("user", {
          subject: "host-1",
          rawToken: "tok",
          raw: { db: "ws_fixture", ac: "admin", exp: Date.now() / 1000 + 600 },
        });
        await next();
      },
    }));

    const createRes = await app.request("/api/meeting/sfu/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "daily", seats: 6, large: false, futureRegionHint: "ap-east" }),
    });
    expect(createRes.status).toBe(201);

    const credRes = await app.request(`/api/meeting/sfu/rooms/${roomId}/credentials`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ consent: true, futureAudioProfile: "music" }),
    });
    expect(credRes.status).toBe(200);
    expect(receivedConsent).toBe(true);

    // Security boundary: invitation governs identity (subject) + permission (role), must stay strict
    const inviteRes = await app.request(`/api/meeting/sfu/rooms/${roomId}/participants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject: "user-2", role: "speaker", unexpectedPermission: "admin" }),
    });
    expect(inviteRes.status).toBe(400);
  });

  test("Payment post-checkout delivery wizard: non-sensitive inputs ignore unknown fields while payment/consent schemas stay strict", () => {
    expect(deliveryBindRequest.safeParse({ country: "US", futureLocale: "en-US" }).success).toBe(true);
    expect(deliveryConfigureRequest.safeParse({
      cloud: { provider: "hetzner", region: "fsn1", size: "M", futureZoneHint: "a" },
      futureWizardStep: 2,
    }).success).toBe(true);
    expect(deliveryRecoverRequest.safeParse({ mode: "retry", futureReason: "timeout" }).success).toBe(true);

    // Security boundary: legal consent & license payment facts remain strict
    expect(deliveryConsent.safeParse({
      planHash: "a".repeat(64),
      termsVersion: "v1",
      termsHash: "b".repeat(64),
      extra: true,
    }).success).toBe(false);
    expect(deliveryLicensePayment.safeParse({
      orderId: "txn_0123456789abcdefghjkmnpq",
      environment: "production",
      licensee: "ctm_0123456789abcdefghjkmnpq",
      paidAt: "2026-12-20T00:00:00Z",
      extraAmountOverride: 0,
    }).success).toBe(false);
  });
});

describe("Security boundaries: permissions, money, and identity remain strictly validated", () => {
  test("Identity/token reissue (/api/session/renew-scope) rejects extra unknown fields", async () => {
    const app = new Hono().onError(handleError).route("/", createSessionRoutes(
      {
        resolveStartupWorkspaces: async () => ({ kind: "empty", canCreate: false }),
        resolveSwitchScope: async () => ({ kind: "forbidden" }),
        resolveCollaborationScope: async () => ({ kind: "forbidden" }),
        resolveRenewalScope: async () => ({ kind: "forbidden" }),
        listUserWorkspaces: async () => [],
      } as never,
      { updateUserScope: async () => { throw new Error("should not reach IdP"); } } as never,
      () => async (c, next) => {
        c.set("user", {
          subject: "user-1",
          rawToken: "tok",
          raw: { db: "ws_1", ac: "participant", exp: Date.now() / 1000 + 600, iss: "https://idp.test" },
        });
        await next();
      },
      { enabled: async () => true },
    ));

    const res = await app.request("/api/session/renew-scope", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dbName: "ws_1", role: "admin" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "workspace-scope-override-invalid" } });
  });

  test("Workspace selection authority receipt target rejects extra unknown fields", () => {
    expect(selectionReceiptTarget.safeParse({
      workspaceSlug: "acme",
      requestId: "11111111-2222-4333-8444-555555555555",
      proof: "a".repeat(43),
      role: "admin",
    }).success).toBe(false);
  });

  test("Payment/subscription billing change & confirmation schemas reject extra unknown fields", () => {
    expect(sandboxChangeRequest.safeParse({ kind: "plan", tier: "business", priceOverrideMinor: 0 }).success).toBe(false);
    expect(sandboxChangeRequest.safeParse({ kind: "seats", seats: 5, discountPercent: 100 }).success).toBe(false);
    expect(sandboxChangeConfirm.safeParse({
      quoteId: "11111111-2222-4333-8444-555555555555",
      confirm: true,
      amountMinor: "0",
    }).success).toBe(false);
  });

  test("Creditor voting weight/amount schemas remain strictly validated", () => {
    expect(employeeOfflineBallotSchema.safeParse({
      approveCount: 2,
      approveAmount: 1000,
      nonApproveCount: 0,
      nonApproveAmount: 0,
      reference: "Ballot #1",
      extraWeight: 999999,
    }).success).toBe(false);
    expect(rosterVotingSettingsSchema.safeParse({
      threshold: "ordinary",
      totalUnsecuredWeight: 5000,
      overrideQuorum: 0,
    }).success).toBe(false);
  });
});
