import { mount } from "svelte";
import PrivateMeeting from "../src/features/meeting/PrivateMeeting.svelte";

declare global {
  interface Window {
    __roomConnected?: number;
    __roomInstances?: unknown[];
    __transcriptSockets?: FakeTranscriptSocket[];
    __professionalLabelValues?: { subject_type: string };
    __professionalSavedColumns?: { key: string; label: string; options?: string[] }[];
    __professionalAppliedFilters?: { key: string; op: string; value: unknown }[];
    __professionalSetLegacyPresence?: (value: boolean | null) => void;
  }
}

/** 转写流假 WebSocket：只拦截 transcription/stream URL，其余拒绝连接。
 * 测试经 window.__transcriptSockets 驱动 open/provider 帧的时序。 */
class FakeTranscriptSocket {
  binaryType = "arraybuffer";
  readyState = 0;
  bufferedAmount = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];
  constructor(readonly url: string) {
    window.__transcriptSockets = window.__transcriptSockets ?? [];
    window.__transcriptSockets.push(this);
    // 连接立即算开通（readyState OPEN），但服务端帧由测试控速注入——
    // 「通道已连、provider 未接通」正是待验证的中间态。
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(frame: unknown) { this.sent.push(frame); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 } as CloseEvent); }
  /** 测试驱动：注入服务端 JSON 帧（{t:"provider"} / {t:"error",code}）。 */
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly CONNECTING = 0;
}

window.WebSocket = FakeTranscriptSocket as never;

const params = new URLSearchParams(window.location.search);
const target = document.getElementById("app")!;
if (params.get("mode") === "paper-tasks") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: PaperAssignments } = await import("../src/components/PaperAssignments.svelte");
  mount(PaperAssignments, { target, props: { slug: "example",
    selected: params.has("manage") ? ["creditor_roster:one","creditor_roster:two"] : undefined } });
} else if (params.get("mode") === "paper-verification") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: PaperAdditions } = await import("../src/components/PaperAdditions.svelte");
  mount(PaperAdditions, { target, props: { slug: "example", submission: "claim_submission:example",
    roster: "creditor_roster:example", allowVerification: true } });
} else if (params.get("mode") === "paper-intake") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: PaperClaim } = await import("../src/components/PaperClaim.svelte");
  mount(PaperClaim, { target, props: { endpoint: "/api/fixture/paper", slug: "example", row: { id: "creditor_roster:fixture", name: "Fixture", identity_code: "SYNTHETIC" }, onsubmitted: () => { target.dataset.paperSubmitted = String(Number(target.dataset.paperSubmitted ?? 0) + 1); } } });
} else if (params.get("mode") === "professional-labels") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: RecordForm } = await import("../src/features/editor/components/RecordForm.svelte");
  const values = { subject_type: params.get("table") === "ordinary" ? "person" : "individual" };
  window.__professionalLabelValues = values;
  mount(RecordForm, { target, props: {
    tableName: params.get("table") === "ordinary" ? "ent_fixture" : "creditor_roster",
    columns: [{ key: "subject_type", label: "主体类型", fieldType: "single_select", options: ["enterprise", "person", "individual"] }],
    values,
  } });
} else if (params.get("mode") === "roster-english-import") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: ClaimsImportDialog } = await import("../src/components/ClaimsImportDialog.svelte");
  mount(ClaimsImportDialog, { target, props: { workspaceSlug: "fixture", layout: "page" } });
} else if (params.get("mode") === "professional-field-settings" || params.get("mode") === "professional-filter") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  if (params.get("mode") === "professional-field-settings") {
    const { editorUi } = await import("../src/features/editor/lib/editor-ui.svelte");
    const { default: FieldsModal } = await import("../src/features/editor/modals/FieldsModal.svelte");
    mount(FieldsModal, { target });
    editorUi.openFieldEditor("subject_type");
  } else {
    const { default: FilterPanel } = await import("../src/features/editor/tool-panels/FilterPanel.svelte");
    mount(FilterPanel, { target });
  }
} else if (params.get("mode") === "roster-public-schedule") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  const { default: RosterMeetingScreen } = await import("../src/features/meeting/RosterMeetingScreen.svelte");
  mount(RosterMeetingScreen, { target, props: { pass:"fixture-only", checkLabel:"" } });
} else if (params.get("mode") === "roster-admin" || params.get("mode") === "roster-polls") {
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  setPageLocale(params.get("locale") === "en" ? "en" : "zh");
  if (params.get("mode") === "roster-admin") {
    const { default: Admin } = await import("../src/features/meeting/RosterMeetingAdmin.svelte");
    mount(Admin, { target, props: { slug: "fixture", onhost: (room: string) => { target.dataset.joinedRoom = room; }, onend: () => undefined, onback: () => undefined } });
  } else {
    const [{ default: Polls }, { createPublicRosterApi }] = await Promise.all([
      import("../src/features/meeting/RosterMeetingPolls.svelte"), import("../src/lib/meeting/roster"),
    ]);
    mount(Polls, { target, props: { api: createPublicRosterApi(undefined, "roster_meeting:fixture", "fixture-slot"), attendeeName: "Fixture", ended: false } });
  }
} else mount(PrivateMeeting, {
  target,
  props: { initialRoom: "", initialSeats: 8, maxSeats: 8, onback: () => undefined },
});
