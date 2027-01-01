import { mergeConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import base from "../vite.config";

/** PrivateMeeting 挂载夹具：仅对 PrivateMeeting.svelte 的 import 生效的模块桩。
 * livekit-client 替换为内存 Room 桩（无 WebRTC/信令），surreal/members/ice/notes 换为空实现；
 * sfu HTTP API 走真实 fetch（测试用 page.route 拦截控速），转写 socket 走页面内假 WebSocket。 */
function meetingMocks(): Plugin {
  return {
    name: "private-meeting-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      // auth 模块全局拦截：夹具页没有真实 OIDC，sfu 请求层只需要一个非空 token。
      if (source === "../auth" || source.endsWith("/lib/auth")) return "\0pm-auth-mock";
      // 只给专业字段的真实组件挂载测试提供编辑器状态与写入回执，不访问数据库。
      if (/\/(?:FieldsModal|FilterPanel)\.svelte$/u.test(importer ?? "")
        && source === "../../../lib/editor-store.svelte") return "\0professional-editor-fixture";
      if (importer?.endsWith("/ClaimsImportDialog.svelte")) {
        if (source === "../lib/workspace-store.svelte") return "\0roster-import-workspace-fixture";
        if (source === "../lib/workbooks.svelte") return "\0roster-import-workbooks-fixture";
        if (source === "../lib/surreal") return "\0pm-surreal-mock";
      }
      if (importer?.endsWith("/FieldsModal.svelte")) {
        if (source === "../../../lib/permissions.svelte") return "\0professional-admin-fixture";
        if (source === "../lib/editor-structure.svelte") return "\0professional-mutation-fixture";
        if (source === "../../../lib/surreal") return "\0pm-surreal-mock";
      }
      if (source === "../../lib/surreal" && /\/RosterMeeting(?:Admin|Records)\.svelte$/u.test(importer ?? "")) return "\0pm-roster-db-mock";
      if (importer?.endsWith("/BankruptcyCasePanel.svelte")) {
        if (source === "../lib/surreal") return "\0paper-case-db-fixture";
        if (source === "../lib/workspace-store.svelte") return "\0paper-case-workspace-fixture";
      }
      if (importer?.endsWith("RosterMeetingRecords.svelte") && source === "../../components/CreditorAnnouncementsDialog.svelte") {
        return fileURLToPath(new URL("./mocks/Empty.svelte", import.meta.url));
      }
      if (!importer?.endsWith("PrivateMeeting.svelte")) return null;
      if (source === "livekit-client") return "\0pm-livekit-mock";
      if (source === "../../lib/surreal") return "\0pm-surreal-mock";
      if (source === "../../lib/members-data") return "\0pm-members-mock";
      if (source === "../../lib/meeting/ice") return "\0pm-ice-mock";
      if (source === "../../lib/meeting/meeting-notes") return "\0pm-notes-mock";
      return null;
    },
    load(id) {
      if (id === "\0professional-editor-fixture") return `
        const tableName = new URLSearchParams(location.search).get("table") === "ordinary" ? "ent_fixture" : "creditor_roster";
        const columns = [{ key: "subject_type", label: "主体类型", fieldType: "single_select", options: ["enterprise", "person", "individual"] }];
        export const editorStore = {
          columns,
          sheets: [{ id: "sheet:fixture", tableName, label: "Fixture", columns }],
          activeSheetId: "sheet:fixture",
          saving: false, loading: false, saveError: null,
          viewParams: { filters: [{ key: "subject_type", op: "eq", value: "person" }], filterMode: "and" },
          async updateFields(next) { window.__professionalSavedColumns = structuredClone(next); return true; },
          async setFilters(next) { window.__professionalAppliedFilters = structuredClone(next); return true; },
          watchLegacyCreditorPresence(listener) {
            window.__professionalSetLegacyPresence = listener;
            listener(new URLSearchParams(location.search).get("legacy") === "1");
            return () => { delete window.__professionalSetLegacyPresence; };
          },
          clearCalendarFormatPreview() {}
        };
      `;
      if (id === "\0roster-import-workspace-fixture") return "export function getCurrentWorkspace() { return null; } export function getConnectionState() { return \"closed\"; }";
      if (id === "\0roster-import-workbooks-fixture") return "export const workbooksStore = { async load() {} };";
      if (id === "\0professional-admin-fixture") return "export function canWriteSharedStructure() { return true; }";
      if (id === "\0professional-mutation-fixture") return "export function runEditorMutation(run) { return run(); }";
      if (id === "\0pm-auth-mock") {
        return `export async function refresh() { return "fixture-token"; }
          export function getToken() { return "fixture-token"; }
          export function getUser() { return { profile: { name: "主持人" } }; }
          export async function signinRedirect() { return undefined; }
          export async function signoutRedirect() { return undefined; }`;
      }
      if (id === "\0pm-livekit-mock") {
        return `
          export const DisconnectReason = { ROOM_DELETED: "ROOM_DELETED", PARTICIPANT_REMOVED: "PARTICIPANT_REMOVED", DUPLICATE_IDENTITY: "DUPLICATE_IDENTITY" };
          export const RoomEvent = {
            RoomMetadataChanged: "RoomMetadataChanged", TrackPublished: "TrackPublished", TrackUnpublished: "TrackUnpublished",
            TrackMuted: "TrackMuted", TrackUnmuted: "TrackUnmuted", TrackSubscribed: "TrackSubscribed", TrackUnsubscribed: "TrackUnsubscribed",
            ParticipantConnected: "ParticipantConnected", ParticipantDisconnected: "ParticipantDisconnected",
            ActiveSpeakersChanged: "ActiveSpeakersChanged", AudioPlaybackStatusChanged: "AudioPlaybackStatusChanged",
            LocalTrackPublished: "LocalTrackPublished", LocalTrackUnpublished: "LocalTrackUnpublished", ParticipantPermissionsChanged: "ParticipantPermissionsChanged",
            ParticipantAttributesChanged: "ParticipantAttributesChanged",
            SignalReconnecting: "SignalReconnecting", Reconnecting: "Reconnecting", Reconnected: "Reconnected", Disconnected: "Disconnected",
          };
          export const Track = {
            Source: { Microphone: "microphone", Camera: "camera", ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" },
            Kind: { Video: "video", Audio: "audio" },
          };
          export class Room {
            constructor() {
              this.localParticipant = {
                audioTrackPublications: new Map(), identity: "host-subject", isMicrophoneEnabled: false, isCameraEnabled: false, isScreenShareEnabled: false,
                permissions: { canPublish: true },
                getTrackPublication: () => undefined,
                unpublishTrack: async () => { this.localParticipant.audioTrackPublications.clear(); },
                setMicrophoneEnabled: async (enabled) => {
                  window.__deviceCalls = window.__deviceCalls ?? [];
                  window.__deviceCalls.push({ kind: "mic", enabled });
                  this.localParticipant.isMicrophoneEnabled = enabled;
                  if (enabled) this.localParticipant.audioTrackPublications.set("mic", {track: {
                    mediaStreamTrack: { enabled: true },
                    stop: () => {
                      window.__micStops = (window.__micStops ?? 0) + 1;
                      this.localParticipant.isMicrophoneEnabled = false;
                    },
                  }});
                  else this.localParticipant.audioTrackPublications.clear();
                },
                setCameraEnabled: async (enabled) => {
                  window.__deviceCalls = window.__deviceCalls ?? []; window.__deviceCalls.push({ kind: "camera", enabled });
                  this.localParticipant.isCameraEnabled = enabled;
                },
                setScreenShareEnabled: async (enabled) => {
                  window.__deviceCalls = window.__deviceCalls ?? []; window.__deviceCalls.push({ kind: "screen", enabled });
                  this.localParticipant.isScreenShareEnabled = enabled;
                },
              };
              this.remoteParticipants = new Map();
              this.activeSpeakers = [];
              this.canPlaybackAudio = true;
              this.metadata = "";
              window.__roomInstances = window.__roomInstances ?? [];
              window.__roomInstances.push(this);
            }
            on(event, handler) {
              this.__handlers = this.__handlers ?? new Map();
              if (!this.__handlers.has(event)) this.__handlers.set(event, []);
              this.__handlers.get(event).push(handler);
              window.__roomEmit = (name) => {
                const room = window.__roomInstances?.at(-1);
                for (const h of room?.__handlers?.get(name) ?? []) h();
              };
              return this;
            }
            async connect() { window.__roomConnected = (window.__roomConnected ?? 0) + 1; }
            async disconnect() {}
            async startAudio() {}
            prepareConnection() {}
            registerTextStreamHandler() {}
            unregisterTextStreamHandler() {}
          }
        `;
      }
      if (id === "\0paper-case-workspace-fixture") return `export function getCurrentWorkspace() { return {slug:"fixture", dbName:"fixture",role:"admin"}; }
        export function getConnectionState() { return "open"; }`;
      if (id === "\0paper-case-db-fixture") return `
        const connection = {
          async query(sql, bindings = {}) {
            if (sql.startsWith("SELECT * FROM bankruptcy_case:current")) return window.__paperCase ? [window.__paperCase] : [];
            if (sql.startsWith("UPSERT $id MERGE $data")) {
              if (window.__paperCaseSaveFails) throw new Error("fixture case save refused");
              window.__paperCase = { ...bindings.data, id: "bankruptcy_case:current", updated_at: new Date() };
              return [{ id: "bankruptcy_case:current" }];
            }
            return [];
          },
          async transaction(run) { return run(connection); }
        };
        export function getSurreal() { return connection; }`;
      if (id === "\0pm-surreal-mock") return `export function getSurreal() { return {}; }`;
      if (id === "\0pm-roster-db-mock") return `export function getSurreal() { return { async query() { return []; } }; }
        export function isWorkspaceConnectionWriteLocked() { return false; }`;
      if (id === "\0pm-members-mock") return `export async function loadMemberRows() { return []; }`;
      if (id === "\0pm-ice-mock") return `export async function fetchMeetingIce() { return undefined; }`;
      if (id === "\0pm-notes-mock") {
        return `
          export const MEETING_TIME_ZONE = "Asia/Shanghai";
          export function defaultNoteTitle() { return "会议记录"; }
          export async function openMeetingNote() { return []; }
          export async function requestMinutes() { return "requested"; }
          export async function saveUtterances(conn, room, list) {
            window.__noteSaves = window.__noteSaves ?? [];
            for (const seg of list) window.__noteSaves.push({ room, seq: seg.seq, at: seg.at, text: seg.text });
            return undefined;
          }
          export async function updateMeetingNote() { return undefined; }
        `;
      }
      return null;
    },
  };
}

export default mergeConfig(base, {
  // The browser fixture loads editor and roster modules outside the application entry graph.
  // Discover this graph before navigation, as in the shadcn fixture, rather than
  // reloading the page when the first new dependency is discovered during a test.
  optimizeDeps: { entries: ["e2e/private-meeting-harness.html"] },
  server: { hmr: false },
  plugins: [meetingMocks()],
});
