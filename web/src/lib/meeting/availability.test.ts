import { meetingZh } from "../i18n/meeting.zh";
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadMeetingAvailability, meetingAvailabilityNotice, MEETING_DISABLED_REASON, CHECKING_AVAILABILITY, type MeetingAvailabilityProbes } from "./availability";
import { MeetingRpcError } from "./rpc";
import { SfuRequestError } from "./sfu";
import { RosterRequestError } from "./roster";
import { createMeetingV2Rpc, fetchGuestIce, meetingV2Capability } from "./v2";

const ok = async () => "meeting_v1";
const unavailable = async () => { throw new MeetingRpcError("unavailable"); };
const status503 = async () => { throw Object.assign(new Error("名册会议服务尚未启用"), { status: 503 }); };
const offline = async () => { throw new TypeError("Failed to fetch"); };

function probes(overrides: Partial<MeetingAvailabilityProbes> = {}): MeetingAvailabilityProbes {
  return { daily: ok, guest: async () => ({ guestEnabled: true }), sfu: async () => ({ enabled: true, maxSeats: 50 }), roster: async () => [], ...overrides };
}

describe("会议入口能力预检（JJI-015）", () => {
  test("全部开通：无提示，透传 SFU 席位", async () => {
    const value = await loadMeetingAvailability(probes());
    expect(value).toEqual({ daily: "enabled", guest: "enabled", sfu: "enabled", roster: "enabled", maxSeats: 50 });
    expect(meetingAvailabilityNotice(value, true)).toBeNull();
  });

  test("trial 工作区未启用：首屏即给出三个入口的禁用原因与开通方式", async () => {
    const value = await loadMeetingAvailability(probes({
      daily: unavailable,
      guest: unavailable,
      sfu: async () => ({ enabled: false, maxSeats: 0 }),
      roster: status503,
    }));
    expect(value).toEqual({ daily: "disabled", guest: "disabled", sfu: "disabled", roster: "disabled", maxSeats: 0 });
    const notice = meetingAvailabilityNotice(value, true);
    expect(notice?.tone).toBe("warning");
    expect(notice?.lines).toEqual([MEETING_DISABLED_REASON.daily, MEETING_DISABLED_REASON.guest, MEETING_DISABLED_REASON.roster]);
    for (const line of notice?.lines ?? []) expect(line).toContain("申请开通");
    expect(meetingAvailabilityNotice(value, false)?.lines).not.toContain(MEETING_DISABLED_REASON.roster);
  });

  test("6 秒后返回 guestEnabled: false 时禁用访客会议入口", async () => {
    const fetcher = spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      await Bun.sleep(6_000);
      init?.signal?.throwIfAborted();
      return Response.json({ version: "meeting_v2", guestEnabled: false });
    });
    try {
      const value = await loadMeetingAvailability(probes({ guest: meetingV2Capability }));
      expect(value.guest).toBe("disabled");
      expect(value.daily).toBe("enabled");
      expect(meetingAvailabilityNotice(value, true)?.lines).toEqual([MEETING_DISABLED_REASON.guest]);
    } finally {
      fetcher.mockRestore();
    }
  }, 12_000);

  test("V2 能力、会议 RPC 和访客 ICE 均使用 10 秒超时", async () => {
    const deadline = spyOn(AbortSignal, "timeout");
    const fetcher = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ version: "meeting_v2", guestEnabled: false }))
      .mockResolvedValueOnce(Response.json({ version: "meeting_v2" }))
      .mockResolvedValueOnce(Response.json({ iceServers: [], ttlSeconds: 60 }));
    try {
      expect((await meetingV2Capability()).guestEnabled).toBe(false);
      expect(await createMeetingV2Rpc("member").capability()).toBe("meeting_v2");
      expect((await fetchGuestIce("fixture-connection")).relay).toEqual([]);
      expect(deadline.mock.calls).toEqual([[10_000], [10_000], [10_000]]);
    } finally {
      deadline.mockRestore();
      fetcher.mockRestore();
    }
  });

  test("名册以列表探测为准：SFU 关闭但名册服务可用时不禁用；未探测时按 SFU 推断", async () => {
    const sfuOff = { sfu: async () => ({ enabled: false, maxSeats: 0 }) };
    expect((await loadMeetingAvailability(probes(sfuOff))).roster).toBe("enabled");
    expect((await loadMeetingAvailability(probes({ ...sfuOff, roster: undefined }))).roster).toBe("disabled");
    expect((await loadMeetingAvailability(probes({ roster: status503 }))).roster).toBe("disabled");
  });

  test("网络失败只记 unknown，不误拦入口，并给出中文说明", async () => {
    const value = await loadMeetingAvailability(probes({ daily: offline, guest: offline, sfu: offline, roster: offline }));
    expect(value).toMatchObject({ daily: "unknown", guest: "unknown", sfu: "unknown", roster: "unknown" });
    expect(meetingAvailabilityNotice(value, true)).toEqual({ tone: "info", lines: ["暂时无法确认会议能力是否已开通，入会失败时请稍后重试"] });
  });

  test("检查中显示加载提示", () => {
    expect(meetingAvailabilityNotice(CHECKING_AVAILABILITY, false)?.lines).toEqual(["正在检查当前工作区的会议能力…"]);
  });

  test("团队会议使用普通入会入口，私有媒体节点位于折叠入口并提示文字合议", () => {
    const screen = readFileSync(new URL("../../features/meeting/MeetingScreen.svelte", import.meta.url), "utf8");
    const privateMeeting = readFileSync(new URL("../../features/meeting/PrivateMeeting.svelte", import.meta.url), "utf8");
    expect(screen).toContain("<h2>{copy.internalMeeting}</h2>");
    expect(meetingZh.meetingScreen.internalMeeting).toBe("团队内部会议");
    expect(screen).toMatch(/data-testid="meeting-create"[^>]*onclick=\{\(\) => openPrejoin\(\{ kind: "create" \}\)\}/u);
    expect(screen).toMatch(/<details class="card private-entry">\s*<summary>\{copy\.privateMeetingSummary\}/u);
    expect(meetingZh.meetingScreen.privateMeetingSummary).toStartWith("私有大会");
    expect(privateMeeting).toContain("copy.backToTeamMeeting");
    expect(meetingZh.privateMeeting.backToTeamMeeting).toBe("返回团队内部会议");
    expect(privateMeeting).toContain("copy.continueInTeamMeeting");
    expect(meetingZh.privateMeeting.continueInTeamMeeting).toContain("继续文字合议");
  });

  test("边缘切换期 503 hono-origin-unreachable 记为 unknown，普通 503 仍记为 disabled", async () => {
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ error: { code: "hono-origin-unreachable" } }, { status: 503 }),
    );
    try {
      const value = await loadMeetingAvailability(probes({
        guest: meetingV2Capability,
        sfu: async () => { throw new SfuRequestError(503, "unavailable", "hono-origin-unreachable"); },
        roster: async () => { throw new RosterRequestError(503, "unavailable", "hono-origin-unreachable"); },
      }));
      expect(value).toMatchObject({ guest: "unknown", sfu: "unknown", roster: "unknown" });
    } finally {
      fetcher.mockRestore();
    }
    const disabled = await loadMeetingAvailability(probes({
      guest: async () => { throw new MeetingRpcError("unavailable", 503); },
      sfu: async () => { throw new SfuRequestError(503, "disabled"); },
      roster: status503,
    }));
    expect(disabled).toMatchObject({ guest: "disabled", sfu: "disabled", roster: "disabled" });
    const privateMeeting = readFileSync(new URL("../../features/meeting/PrivateMeeting.svelte", import.meta.url), "utf8");
    expect(privateMeeting).toContain('cause.code !== "hono-origin-unreachable"');
  });
});
