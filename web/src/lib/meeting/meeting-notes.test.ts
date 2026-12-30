import { expect, test } from "bun:test";
import { dueLabel, meetingNoteMarkdown, type MeetingNoteDetail } from "./meeting-notes";

test("待办期限：换算日期标明推算并附原话；只有原话或旧版文本时原样显示", () => {
  expect(dueLabel({ due: "2026-12-09", dueSaid: "下周三之前" })).toBe("2026年12月9日（推算，原话「下周三之前」）");
  expect(dueLabel({ due: "2026-12-15", dueSaid: "2026-12-15" })).toBe("2026年12月15日");
  expect(dueLabel({ due: "2026-12-15", dueSaid: "12月15日前" })).toBe("2026年12月15日（原话「12月15日前」）");
  expect(dueLabel({ due: "2026-12-05", dueSaid: "12月15日前" })).toBe("2026年12月5日（推算，原话「12月15日前」）");
  expect(dueLabel({ due: null, dueSaid: "尽快" })).toBe("尽快");
  expect(dueLabel({ due: "2026年12月9日前（下周三之前）" })).toBe("2026年12月9日前（下周三之前）");
  expect(dueLabel({ due: null, dueSaid: null })).toBe("未明确");
});

test("Markdown：核对清单紧跟概述，时间按本地时间；旧版纪要的 caveats 仍作为需人工核对", () => {
  const at = new Date("2026-12-02T12:23:52Z");
  const note: MeetingNoteDetail = {
    room: "r", title: "周例会", kind: "private", startedAt: at, minutesStatus: "ready", mine: true, participants: [],
    minutes: {
      deadlineTimeZone: "America/Phoenix",
      summary: "会议布置了两项工作。", topics: [], decisions: [], openQuestions: [], caveats: ["录音中段有中断"],
      actionItems: [{ task: "发补正通知", owner: "李助理", due: "2026-12-09", dueSaid: "下周三之前", refs: [1] }],
      checks: [{ kind: "名称", content: "转写为中信银行，已按名单更正为中兴银行", refs: [1] }],
      requests: [{ party: "华辰建设有限公司（代理人刘经理）", content: "变价方案前听取我方意见", status: "未回应", response: null, refs: [1] }],
    },
  };
  const md = meetingNoteMarkdown(note, [{ seq: 1, speakerId: "a", speakerName: "王律师", text: "好。", at }]);
  expect(md).toContain(`- 时间：${at.toLocaleString("zh-CN", { hour12: false })}（本地时间）`);
  expect(md).toContain("期限推算时区为 America/Phoenix");
  expect(md.indexOf("## 需人工核对")).toBeGreaterThan(md.indexOf("## 会议概述"));
  expect(md).toContain("- 【名称】转写为中信银行，已按名单更正为中兴银行（依据发言 #1）");
  expect(md).toContain("| 发补正通知 | 李助理 | 2026年12月9日（推算，原话「下周三之前」） | #1 |");
  expect(md).toContain("## 其他提示\n\n- 录音中段有中断");
  expect(md).toContain("## 各方诉求与主张\n\n- **华辰建设有限公司（代理人刘经理）**：变价方案前听取我方意见（依据发言 #1）\n  - 未回应");
  expect(md).toContain(`1. [${at.toLocaleTimeString("zh-CN", { hour12: false })}] **王律师**：好。`);
  const legacy = meetingNoteMarkdown({ ...note, minutes: { ...note.minutes!, checks: undefined } }, []);
  expect(legacy).toContain("## 需人工核对\n\n- 录音中段有中断");
});

test("工作日期限在待办表里直接提示未扣节假日", () => {
  expect(dueLabel({ due: "2026-12-14", dueSaid: "七个工作日内" })).toBe("2026年12月14日（按周一至周五推算、未扣节假日，原话「七个工作日内」）");
  expect(dueLabel({ due: "2026-12-10", dueSaid: "会后七日内" })).toBe("2026年12月10日（推算，原话「会后七日内」）");
});
