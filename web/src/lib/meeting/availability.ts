import { meetingErrorCode } from "./rpc";
import { MEETING_V2_TIMEOUT_MS } from "./v2";

/** 会议入口首屏能力预检：在进入设备检查前就确定各入口是否可用。 */
export type CapabilityState = "checking" | "enabled" | "disabled" | "unknown";

export type MeetingAvailability = {
  /** 「立即开会」：工作区原生会议函数（fn::meeting_*）。 */
  daily: CapabilityState;
  /** 「创建可邀请访客的会议」：V2 会议服务 + 访客站点。 */
  guest: CapabilityState;
  /** 私有大会与名册会议依赖的 SFU 服务。 */
  sfu: CapabilityState;
  /** 名册会议管理服务：以名册列表探测为准（仅管理员）；未探测时按 SFU 推断。 */
  roster: CapabilityState;
  maxSeats: number;
};

export type MeetingAvailabilityProbes = {
  daily(): Promise<unknown>;
  /** 已认证 V2 member capability；`guestEnabled === false` 表示部署未配置访客站点。 */
  guest(): Promise<{ guestEnabled?: boolean }>;
  sfu(): Promise<{ enabled: boolean; maxSeats: number }>;
  roster?: () => Promise<unknown>;
};

export const CHECKING_AVAILABILITY: MeetingAvailability = {
  daily: "checking",
  guest: "checking",
  sfu: "checking",
  roster: "checking",
  maxSeats: 0,
};

const PROBE_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, timeoutMs = PROBE_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function errorStatus(error: unknown): number | null {
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" ? status : null;
}

/** 只有服务端明确表示「未启用」才判 disabled；网络/超时等记为 unknown，不误拦入口。 */
function stateOf(error: unknown): CapabilityState {
  if (meetingErrorCode(error) === "unavailable" || errorStatus(error) === 503) return "disabled";
  return "unknown";
}

async function probe(run: () => Promise<unknown>): Promise<CapabilityState> {
  try {
    await withTimeout(run());
    return "enabled";
  } catch (error) {
    return stateOf(error);
  }
}

export async function loadMeetingAvailability(probes: MeetingAvailabilityProbes): Promise<MeetingAvailability> {
  const [daily, guest, sfu, roster] = await Promise.all([
    probe(probes.daily),
    withTimeout(probes.guest(), MEETING_V2_TIMEOUT_MS).then(
      (value): CapabilityState => (value.guestEnabled === false ? "disabled" : "enabled"),
      stateOf,
    ),
    withTimeout(probes.sfu()).then(
      (value) => ({ state: (value.enabled ? "enabled" : "disabled") as CapabilityState, maxSeats: value.enabled ? value.maxSeats : 0 }),
      (error: unknown) => ({ state: stateOf(error), maxSeats: 0 }),
    ),
    probes.roster ? probe(probes.roster) : Promise.resolve<CapabilityState>("checking"),
  ]);
  return { daily, guest, sfu: sfu.state, roster: roster !== "checking" ? roster : sfu.state === "disabled" ? "disabled" : "unknown", maxSeats: sfu.maxSeats };
}

const HOW_TO_ENABLE = "请联系工作区管理员向平台运营申请开通会议能力后再试";

export const MEETING_DISABLED_REASON = {
  daily: `当前工作区尚未启用会议能力，暂不能发起会议。${HOW_TO_ENABLE}`,
  guest: `当前工作区尚未启用访客会议，暂不能创建可邀请访客的会议。${HOW_TO_ENABLE}`,
  roster: `当前工作区尚未启用名册会议（需开通 SFU 会议服务）。${HOW_TO_ENABLE}`,
} as const;

export type MeetingAvailabilityNotice = { tone: "info" | "warning"; lines: string[] };

/** 首屏能力提示；全部可用时返回 null。 */
export function meetingAvailabilityNotice(value: MeetingAvailability, isAdmin: boolean): MeetingAvailabilityNotice | null {
  const states = [value.daily, value.guest, ...(isAdmin ? [value.roster] : [])];
  if (states.some((state) => state === "checking")) return { tone: "info", lines: ["正在检查当前工作区的会议能力…"] };
  const lines: string[] = [];
  if (value.daily === "disabled") lines.push(MEETING_DISABLED_REASON.daily);
  if (value.guest === "disabled") lines.push(MEETING_DISABLED_REASON.guest);
  if (isAdmin && value.roster === "disabled") lines.push(MEETING_DISABLED_REASON.roster);
  if (lines.length) return { tone: "warning", lines };
  if (states.some((state) => state === "unknown")) {
    return { tone: "info", lines: ["暂时无法确认会议能力是否已开通，入会失败时请稍后重试"] };
  }
  return null;
}
