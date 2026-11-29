import { describe, expect, test } from "bun:test";
import { loadMeetingAvailability, meetingAvailabilityNotice, MEETING_DISABLED_REASON, CHECKING_AVAILABILITY, type MeetingAvailabilityProbes } from "./availability";
import { MeetingRpcError } from "./rpc";
import { meetingV2GuestSiteStatus } from "./v2";

const ok = async () => "meeting_v1";
const unavailable = async () => { throw new MeetingRpcError("unavailable"); };
const status503 = async () => { throw Object.assign(new Error("名册会议服务尚未启用"), { status: 503 }); };
const offline = async () => { throw new TypeError("Failed to fetch"); };

function probes(overrides: Partial<MeetingAvailabilityProbes> = {}): MeetingAvailabilityProbes {
  return { daily: ok, guestMember: ok, guestSite: async () => 403, sfu: async () => ({ enabled: true, maxSeats: 50 }), roster: async () => [], ...overrides };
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
      guestMember: unavailable,
      guestSite: async () => 503,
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

  test("访客站点未配置（guest 端点 503）即判访客会议未启用，不必等到入会", async () => {
    const value = await loadMeetingAvailability(probes({ guestSite: async () => 503 }));
    expect(value.guest).toBe("disabled");
    expect(value.daily).toBe("enabled");
  });

  test("SFU 未开通时名册会议直接禁用", async () => {
    const value = await loadMeetingAvailability(probes({ sfu: async () => ({ enabled: false, maxSeats: 0 }) }));
    expect(value.roster).toBe("disabled");
  });

  test("网络失败只记 unknown，不误拦入口，并给出中文说明", async () => {
    const value = await loadMeetingAvailability(probes({ daily: offline, guestSite: offline, sfu: offline, roster: offline }));
    expect(value).toMatchObject({ daily: "unknown", guest: "unknown", sfu: "unknown", roster: "unknown" });
    expect(meetingAvailabilityNotice(value, true)).toEqual({ tone: "info", lines: ["暂时无法确认会议能力是否已开通，入会失败时请稍后重试"] });
  });

  test("检查中显示加载提示", () => {
    expect(meetingAvailabilityNotice(CHECKING_AVAILABILITY, false)?.lines).toEqual(["正在检查当前工作区的会议能力…"]);
  });
});

describe("访客端点探测", () => {
  test("无 body / 无凭据 POST /api/meeting/v2/guest，只读状态码", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const status = await meetingV2GuestSiteStatus((async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(null, { status: 503 });
    }) as typeof fetch);
    expect(status).toBe(503);
    expect(seen).toEqual([{ url: "/api/meeting/v2/guest", init: { method: "POST", cache: "no-store", credentials: "omit" } }]);
  });
});
