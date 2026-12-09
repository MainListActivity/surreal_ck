import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EgressInfo, EgressStatus } from "@livekit/protocol";
import { EgressClient } from "livekit-server-sdk";
import { MeetingTrackRecording } from "./evidence-recording";

test("按实际启动返回的作业 ID、房间、轨道关联终态，忽略从未启动的作业与已正常结束轨道", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ck-job-reconcile-"));
  const id = randomUUID(), room = "ck-meeting-" + id, track = "TR_example";
  const record = new EgressInfo({ egressId: "EG_ours", roomName: room, request: { case: "track", value: { roomName: room, trackId: track } } });
  const unrelated = new EgressInfo({ ...record, egressId: "EG_other", status: EgressStatus.EGRESS_FAILED });
  class Provider extends EgressClient {
    override async startTrackEgress() { return record; }
    override async listEgress() { return [record, unrelated]; }
  }
  const capture = new MeetingTrackRecording(dir, new Provider("http://127.0.0.1:1", "fixture", "fixture"));
  try {
    await capture.start(room, track, true, Date.now());
    for (const status of [EgressStatus.EGRESS_STARTING, EgressStatus.EGRESS_ACTIVE, EgressStatus.EGRESS_ENDING, EgressStatus.EGRESS_COMPLETE]) {
      record.status = status;
      expect(await capture.dailyJobFailures(id)).toEqual({ failed: false, notFound: [] });
    }
    for (const status of [EgressStatus.EGRESS_FAILED, EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_LIMIT_REACHED]) {
      record.status = status;
      expect((await capture.dailyJobFailures(id)).failed).toBe(true);
    }
    expect((await capture.dailyJobFailures(randomUUID())).failed).toBe(false);
    record.status = EgressStatus.EGRESS_FAILED;
    record.errorCode = 404;
    record.error = "track not found";
    expect(await capture.dailyJobFailures(id)).toEqual({ failed: false, notFound: [track] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
