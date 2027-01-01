import { expect, test } from "bun:test";
import { PublicationDeadline, silenceLocalAudio } from "./publication-guard";

test("expiry runs independently of a hung request, replacing and clearing deadlines cancels old timers", async () => {
  let calls = 0;
  const timer = new PublicationDeadline(() => calls++);
  timer.arm(Date.now() + 50);
  timer.arm(Date.now() + 5_000);
  await Bun.sleep(70);
  expect(calls).toBe(0);
  timer.arm(Date.now() + 20);
  await Bun.sleep(50);
  expect(calls).toBe(1);
  expect(timer.check()).toBe(false);
  timer.arm(Date.now() + 20);
  timer.clear();
  await Bun.sleep(50);
  expect(calls).toBe(1);
});

test("late renewal after sleep cannot silently extend an expired grant", () => {
  let calls = 0;
  const clock = Date.now;
  const timer = new PublicationDeadline(() => calls++);
  try {
    const start = clock();
    timer.arm(start + 120_000);
    Date.now = () => start + 121_000;
    expect(timer.arm(start + 240_000)).toBe(false);
    expect(calls).toBe(1);
    expect(timer.arm(NaN)).toBe(false);
    expect(calls).toBe(2);
  } finally { Date.now = clock; timer.clear(); }
});

test("microphone and screen audio both stop before unpublish resolves", () => {
  const stopped: string[] = [];
  const publications = new Map(["mic", "screen"].map(name => [name, { track: {
    mediaStreamTrack: { enabled: true }, stop: () => stopped.push(name),
  } }]));
  silenceLocalAudio({ localParticipant: { audioTrackPublications: publications, unpublishTrack: () => new Promise(() => {}) } } as unknown as Parameters<typeof silenceLocalAudio>[0]);
  expect(stopped).toEqual(["mic", "screen"]);
  expect([...publications.values()].every(p => !p.track.mediaStreamTrack.enabled)).toBe(true);
});

test("mesh uses server lifetime from request start, tolerates transient errors, honors explicit denial", async () => {
  const { recoveryHarness, SELF } = await import("./controller-recovery.fixture");
  const { MeetingRpcError } = await import("./rpc");
  const leases: number[][] = [];
  const reasons: string[] = [];
  const h = recoveryHarness(SELF, [], {
    onMeshLease: (...lease) => leases.push(lease),
    onAuthorizationLost: reason => reasons.push(reason),
  });
  await h.controller.attach(h.snapshot(), h.clock.now - 2_000);
  expect(leases).toEqual([[h.clock.now + 43_000, h.clock.now + 58_000]]);
  h.rpc.renew = async () => { throw new MeetingRpcError("unavailable"); };
  await h.tick();
  expect(h.controller.view.phase).toBe("live");
  expect(leases).toHaveLength(1);
  h.rpc.renew = async () => { throw new MeetingRpcError("denied"); };
  await h.tick();
  expect(reasons).toEqual(["speechRevoked"]);
  expect(h.controller.view.phase).toBe("removed");
});
