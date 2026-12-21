import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";
import {
  initialRosterMeetingsLoadState,
  onRosterMeetingsLoadFailed,
  onRosterMeetingsLoaded,
  onRosterMeetingsLoadStart,
  setRosterCreateFormOpen,
} from "../../lib/meeting/roster-admin-create-form";
import { meetingEn } from "../../lib/i18n/meeting.en";
import { meetingZh } from "../../lib/i18n/meeting.zh";

describe("RosterMeetingAdmin empty-list auto-open race", () => {
  test("compiles cleanly and never auto-opens create-form before initial list finishes loading", () => {
    const src = readFileSync(new URL("./RosterMeetingAdmin.svelte", import.meta.url), "utf8");
    const out = compile(src, { filename: "RosterMeetingAdmin.svelte", generate: "client" });
    expect(out.js.code.length).toBeGreaterThan(0);

    // 缺陷：列表返回前 meetings 为 []，导致表单自动展开，列表返回后又被卸载并清空草稿。
    expect(src).not.toContain("{#if creating || meetings.length === 0}");
    expect(src).toContain("meetingsLoading");
    expect(src).toContain("meetingsLoaded");
    expect(src).toContain("copy.loadingMeetings");
    expect(src).toContain("{:else if creating}");
    expect(meetingZh.rosterMeetingAdmin.loadingMeetings.length).toBeGreaterThan(0);
    expect(meetingEn.rosterMeetingAdmin.loadingMeetings.length).toBeGreaterThan(0);
  });

  test("header toggle stays available once loaded and uses explicit creating state", () => {
    const src = readFileSync(new URL("./RosterMeetingAdmin.svelte", import.meta.url), "utf8");
    expect(src).toContain("{#if meetingsLoaded}");
    expect(src).toContain("onRosterMeetingsLoaded");
    expect(src).toContain("onRosterMeetingsLoadFailed");
    expect(src).toContain("onRosterMeetingsLoadStart");
  });

  test("slow initial load stays closed until settled, then auto-opens only when truly empty", () => {
    let state = initialRosterMeetingsLoadState();
    expect(state).toEqual({
      loading: true,
      loaded: false,
      error: false,
      creating: false,
      autoOpened: false,
    });

    // 初次返回 0 条会议 -> 自动展开一次。
    state = onRosterMeetingsLoaded(state, 0, false);
    expect(state.loading).toBe(false);
    expect(state.loaded).toBe(true);
    expect(state.creating).toBe(true);
    expect(state.autoOpened).toBe(true);

    // 用户收起新建后，后续刷新即使仍为空也不再强行自动展开。
    state = setRosterCreateFormOpen(state, false);
    state = onRosterMeetingsLoadStart(state);
    state = onRosterMeetingsLoaded(state, 0, false);
    expect(state.creating).toBe(false);
  });

  test("existing meetings returned after slow load never close an open form or discard user draft", () => {
    let state = initialRosterMeetingsLoadState();
    // 慢加载开始，用户没有看到表单；假设用户点击新建开始填写后列表才到达或刷新。
    state = setRosterCreateFormOpen(state, true);
    state = onRosterMeetingsLoadStart(state);
    expect(state.creating).toBe(true);

    // 列表返回已有会议 -> 必须保留 creating=true，不得卸载表单清空已填内容。
    state = onRosterMeetingsLoaded(state, 2, true);
    expect(state.loaded).toBe(true);
    expect(state.creating).toBe(true);

    // 即使某次刷新时 state.creating 为 false，但仍存在草稿，也保留表单可见。
    const withDraftOnly = onRosterMeetingsLoaded({ ...state, creating: false }, 3, true);
    expect(withDraftOnly.creating).toBe(true);
  });

  test("initial load failure shows error state without auto-opening create form", () => {
    let state = onRosterMeetingsLoadStart(initialRosterMeetingsLoadState());
    state = onRosterMeetingsLoadFailed(state);
    expect(state.loading).toBe(false);
    expect(state.loaded).toBe(false);
    expect(state.error).toBe(true);
    expect(state.creating).toBe(false);

    // 重试成功返回已有会议 -> 保持收起。
    state = onRosterMeetingsLoadStart(state);
    state = onRosterMeetingsLoaded(state, 1, false);
    expect(state.loaded).toBe(true);
    expect(state.error).toBe(false);
    expect(state.creating).toBe(false);
  });
});
