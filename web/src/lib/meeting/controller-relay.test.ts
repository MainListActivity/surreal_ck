import { expect, test } from "bun:test";
import { answerFor, PEER, recoveryHarness, SELF } from "./controller-recovery.fixture";

test("复网后旧中继应答失效，双方提前读取新信令并沿用原麦克风", async () => {
  const mic = {} as MediaStreamTrack;
  const options = { autoTick: true, localTrack: () => mic };
  const a = recoveryHarness(SELF, [PEER], options);
  const b = recoveryHarness(PEER, [SELF], options);
  for (const h of [a, b]) h.setEpochs([]);
  try {
    for (const h of [a, b]) await h.controller.attach(h.snapshot(), h.clock.now);
    await Bun.sleep(30);
    async function deliver(index: number) {
      const row = await answerFor(a.posted[index]!.input);
      b.incoming.push({ ...row, answer: null, answer_hash: null });
      return row;
    }
    a.answers.push(await deliver(0));
    for (const h of [a, b]) {
      await h.tick();
      h.edges[0]!.connect();
      h.edges[0]!.fail();
    }
    await a.tick(1_015_000);
    expect(a.posted[1]!.input.route).toBe("relay");
    const stale = await deliver(1);
    for (const h of [b, a]) {
      h.setEpochs([[PEER, 1]]);
      h.clock.now = 1_040_000;
      h.controller.wake(true);
    }
    await Bun.sleep(60);
    expect(b.answered).toHaveLength(2);
    const fresh = await deliver(2);
    a.answers.push(stale);
    const until = Date.now() + 1100;
    while (b.answered.length < 3 && Date.now() < until) await Bun.sleep(10);
    expect(b.answered).toHaveLength(3);
    expect(b.answered[2]!.input.attempt).toBe(fresh.attempt);
    a.answers.push(fresh);
    await Bun.sleep(550);
    expect(a.edges[1]!.acceptedAnswers).toBe(0);
    expect(a.edges[2]!.acceptedAnswers).toBe(1);
    for (const h of [a, b]) {
      expect(h.edges[2]!.options.localTrack("microphone")).toBe(mic);
      h.edges[2]!.connect();
    }
  } finally {
    await a.controller.leave();
    await b.controller.leave();
  }
});

test("中继恢复仅提前三轮，反复收到恢复代次也不能重置预算", async () => {
  const h = recoveryHarness(SELF, [PEER], { autoTick: true });
  try {
    h.setEpochs([]);
    await h.controller.attach(h.snapshot(), h.clock.now);
    await Bun.sleep(40);
    h.answers.push(await answerFor(h.posted[0]!.input));
    await h.tick();
    h.edges[0]!.connect();
    h.edges[0]!.fail();
    await h.tick(1_015_000);
    h.clock.now = 1_040_000;
    h.setEpochs([[PEER, 1]]);
    h.controller.wake(true);
    await Bun.sleep(100);
    const before = h.renewals();
    h.setEpochs([[PEER, 2]]);
    await Bun.sleep(2150);
    expect(h.renewals() - before).toBe(3);
    expect(h.posted).toHaveLength(3);
  } finally { await h.controller.leave(); }
});
