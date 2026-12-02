import { expect, test } from "bun:test";
import { MeetingNoteRecorder, type RecorderStore } from "./meeting-note-recorder";
import type { MeetingNoteParticipant, UtteranceInput } from "./meeting-notes";

function fakeStore() {
  const log: string[] = [];
  const saved: UtteranceInput[] = [];
  const updates: { participants?: MeetingNoteParticipant[]; endedAt?: Date }[] = [];
  let failSaves = 0;
  let minutesStatus = 202;
  let existing: MeetingNoteParticipant[] = [];
  const store: RecorderStore = {
    open: async (input) => { log.push(`open:${input.title}:${input.participants.length}`); return existing; },
    save: async (_room, segments) => {
      if (failSaves > 0) { failSaves--; throw new Error("network"); }
      saved.push(...segments);
      log.push(`save:${segments.length}`);
    },
    update: async (_room, patch) => { updates.push(patch); log.push(`update:${Object.keys(patch).join(",")}`); },
    minutes: async () => {
      log.push("minutes");
      if (minutesStatus !== 202) throw Object.assign(new Error("x"), { status: minutesStatus });
    },
  };
  return {
    store, log, saved, updates,
    failNext: (count: number) => { failSaves = count; },
    minutesReply: (status: number) => { minutesStatus = status; },
    existing: (list: MeetingNoteParticipant[]) => { existing = list; },
  };
}

const segment = (seq: number, speakerId = "PA_host", speaker = "王律师"): UtteranceInput => ({ seq, speakerId, speaker, text: `第${seq}句`, at: 1_000 + seq });

test("建档后按顺序保存定稿，重复轮询到的同一段不重复保存，发言人并入参会名单", async () => {
  const fake = fakeStore();
  const statuses: string[] = [];
  const recorder = new MeetingNoteRecorder({ room: "r1", kind: "private", title: "周例会", store: fake.store, onstatus: (message) => statuses.push(message) });
  recorder.participants([{ id: "PA_host", name: "王律师", role: "host" }]);
  recorder.start();
  recorder.add([segment(1), segment(2)]);
  await recorder.flush();
  recorder.add([segment(2), segment(3, "PA_li", "李助理")]);
  await recorder.flush();
  expect(fake.saved.map((item) => item.seq)).toEqual([1, 2, 3]);
  expect(fake.log[0]).toBe("open:周例会:1");
  expect(fake.updates.at(-1)?.participants).toEqual([
    { id: "PA_host", name: "王律师", role: "host" },
    { id: "PA_li", name: "李助理", role: "speaker" },
  ]);
  expect(statuses).toEqual([]);
});

test("保存失败时提示并保留队列，下次 flush 补写后恢复提示", async () => {
  const fake = fakeStore();
  const statuses: string[] = [];
  const recorder = new MeetingNoteRecorder({ room: "r1", kind: "roster", title: "债权人会议", store: fake.store, onstatus: (message) => statuses.push(message) });
  fake.failNext(1);
  recorder.add([segment(1)]);
  await recorder.flush();
  expect(recorder.pending).toBe(1);
  expect(statuses).toEqual(["文字记录暂未保存，正在重试；请勿关闭页面。"]);
  await recorder.flush();
  expect(recorder.pending).toBe(0);
  expect(fake.saved.map((item) => item.seq)).toEqual([1]);
  expect(statuses.at(-1)).toBe("");
});

test("结束时补写、记结束时间并请求纪要；服务端说无发言时返回 empty；仍有未保存发言时 failed", async () => {
  const fake = fakeStore();
  const end = new Date("2026-12-02T03:00:00Z");
  const recorder = new MeetingNoteRecorder({ room: "r1", kind: "private", title: "t", store: fake.store, onstatus: () => undefined, now: () => end });
  recorder.add([segment(1)]);
  expect(await recorder.finish()).toBe("requested");
  expect(fake.log.slice(-2)).toEqual(["update:endedAt", "minutes"]);
  expect(fake.updates.at(-1)?.endedAt).toBe(end);

  fake.minutesReply(409);
  expect(await recorder.finish()).toBe("empty");

  fake.minutesReply(202);
  fake.failNext(5);
  recorder.add([segment(2)]);
  expect(await recorder.finish()).toBe("failed");
});

test("续记（停止后再次开启转写）时合并记录里已有的参会人，不覆盖前一段的发言人", async () => {
  const fake = fakeStore();
  fake.existing([
    { id: "PA_host", name: "王律师", role: "host" },
    { id: "R_hengtai", name: "恒泰设备制造有限公司", role: "speaker" },
  ]);
  const recorder = new MeetingNoteRecorder({ room: "r1", kind: "roster", title: "债权人会议", store: fake.store, onstatus: () => undefined });
  recorder.participants([{ id: "PA_host", name: "王律师", role: "host" }]);
  recorder.add([segment(9)]);
  await recorder.flush();
  // 名单与记录一致：不写，更不会只剩本段的主持人。
  expect(fake.updates.filter((patch) => patch.participants)).toEqual([]);
  recorder.add([segment(10, "R_huachen", "华辰建设有限公司")]);
  await recorder.flush();
  expect(fake.updates.at(-1)?.participants?.map((person) => person.id).sort()).toEqual(["PA_host", "R_hengtai", "R_huachen"]);
});
