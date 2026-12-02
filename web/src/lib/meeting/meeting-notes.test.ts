import { expect, test } from "bun:test";
import { dueLabel, meetingNoteMarkdown, type MeetingNoteDetail } from "./meeting-notes";

test("待办期限：换算日期标明推算并附原话；只有原话或旧版文本时原样显示", () => {
  expect(dueLabel({ due: "2026-12-09", dueSaid: "下周三之前" })).toBe("2026年12月9日（推算，原话「下周三之前」）");
  expect(dueLabel({ due: "2026-12-15", dueSaid: "2026-12-15" })).toBe("2026年12月15日");
  expect(dueLabel({ due: null, dueSaid: "尽快" })).toBe("尽快");
  expect(dueLabel({ due: "2026年12月9日前（下周三之前）" })).toBe("2026年12月9日前（下周三之前）");
  expect(dueLabel({ due: null, dueSaid: null })).toBe("未明确");
});

test("Markdown：核对清单紧跟概述，时间按北京时间；旧版纪要的 caveats 仍作为需人工核对", () => {
  const at = new Date("2026-12-02T12:23:52Z");
  const note: MeetingNoteDetail = {
    room: "r", title: "周例会", kind: "private", startedAt: at, minutesStatus: "ready", mine: true, participants: [],
    minutes: {
      summary: "会议布置了两项工作。", topics: [], decisions: [], openQuestions: [], caveats: ["录音中段有中断"],
      actionItems: [{ task: "发补正通知", owner: "李助理", due: "2026-12-09", dueSaid: "下周三之前", refs: [1] }],
      checks: [{ kind: "名称", content: "转写为中信银行，已按名单更正为中兴银行", refs: [1] }],
    },
  };
  const md = meetingNoteMarkdown(note, [{ seq: 1, speakerId: "a", speakerName: "王律师", text: "好。", at }]);
  expect(md).toContain("- 时间：2026/12/2 20:23:52（北京时间）");
  expect(md.indexOf("## 需人工核对")).toBeGreaterThan(md.indexOf("## 会议概述"));
  expect(md).toContain("- 【名称】转写为中信银行，已按名单更正为中兴银行（依据发言 #1）");
  expect(md).toContain("| 发补正通知 | 李助理 | 2026年12月9日（推算，原话「下周三之前」） | #1 |");
  expect(md).toContain("## 其他提示\n\n- 录音中段有中断");
  expect(md).toContain("1. [20:23:52] **王律师**：好。");
  const legacy = meetingNoteMarkdown({ ...note, minutes: { ...note.minutes!, checks: undefined } }, []);
  expect(legacy).toContain("## 需人工核对\n\n- 录音中段有中断");
});
