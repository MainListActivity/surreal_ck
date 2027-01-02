import { expect, test } from "bun:test";
import { answerFor, PEER, recoveryHarness, SELF, THIRD } from "./controller-recovery.fixture";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function connected(others = [PEER]) {
  const h = recoveryHarness(SELF, others, { autoTick: true, intervals: { fastMs: 60_000 } });
  h.setEpochs([]);
  let polls = 0;
  const read = h.rpc.pollAnswers;
  h.rpc.pollAnswers = async (...args) => { polls++; return read(...args); };
  await h.controller.attach(h.snapshot(), h.clock.now);
  // Let the initial automatic negotiation finish before driving the clock.
  for (let i = 0; i < 100 && h.posted.length < others.length; i++) await sleep(5);
  expect(h.posted.length).toBe(others.length);
  for (const offer of h.posted) h.answers.push(await answerFor(offer.input));
  await h.tick();
  for (const edge of h.edges) edge.connect();
  return { ...h, polls: () => polls };
}

async function recover() {
  const h = await connected([PEER, THIRD]);
  for (const edge of h.edges) edge.fail();
  await h.tick(h.clock.now + 15_000);
  h.setEpochs([[PEER, 1], [THIRD, 1]]);
  await h.tick(h.clock.now + 25_000);
  expect(h.posted.length).toBe(6);
  await h.tick(h.clock.now + 2600);
  return h;
}

test("恢复应答刚错过轮询时，多人共用一次补查，不增加续租，忽略旧应答", async () => {
  const h = await recover();
  try {
    const polls = h.polls(), renewals = h.renewals();
    for (const row of h.posted.slice(2)) h.answers.push(await answerFor(row.input));
    await sleep(650);
    expect(h.polls()).toBe(polls + 1);
    expect(h.renewals()).toBe(renewals);
    expect(h.edges.slice(2).map(e => e.acceptedAnswers)).toEqual([0, 0, 1, 1]);
  } finally { await h.controller.leave(); }
});

test("正常建连及稳定通话不补查", async () => {
  const h = await connected();
  try {
    await h.tick();
    const polls = h.polls();
    await sleep(650);
    expect(h.polls()).toBe(polls);
  } finally { await h.controller.leave(); }
});

test("离会时取消未执行的补查", async () => {
  const h = await recover();
  const polls = h.polls();
  await h.controller.leave();
  await sleep(650);
  expect(h.polls()).toBe(polls);
});

test("同一成员换席直连共享滚动预算，超限回到原轮询，窗口过后恢复", async () => {
  const h = await connected();
  try {
    for (const [index, expected] of [1, 1, 0, 1].entries()) {
      const next = "5" + String(index).repeat(63);
      h.setMembers([SELF, next]);
      await h.tick(h.clock.now + (index === 3 ? 91_000 : 1000));
      expect(h.posted.at(-1)!.input.route).toBe("direct");
      await h.tick(h.clock.now + 2700);
      const polls = h.polls();
      h.answers.push(await answerFor(h.posted.at(-1)!.input));
      await sleep(500);
      expect(h.polls()).toBe(polls + expected);
      await h.tick();
      expect(h.edges.at(-1)!.acceptedAnswers).toBe(1);
      h.edges.at(-1)!.connect();
    }
  } finally { await h.controller.leave(); }
});

test("补查在途时常规应答先到，同一条应答只能应用一次", async () => {
  const h = await recover();
  try {
    const answer = await answerFor(h.posted.at(-1)!.input);
    let finish!: () => void;
    const read = h.rpc.pollAnswers;
    h.rpc.pollAnswers = () => new Promise(resolve => { finish = () => resolve([answer]); });
    await sleep(500);
    h.rpc.pollAnswers = read;
    h.answers.push(answer);
    await h.tick();
    finish();
    await sleep(10);
    expect(h.edges.at(-1)!.acceptedAnswers).toBe(1);
  } finally { await h.controller.leave(); }
});

test("同一中继第二轮仍刚错过应答时用剩余补查预算，不增加续租", async () => {
  const h = await recover();
  try {
    await sleep(440);
    await h.tick(h.clock.now + 1400);
    const polls = h.polls(), renewals = h.renewals();
    for (const row of h.posted.slice(-2)) h.answers.push(await answerFor(row.input));
    await sleep(480);
    expect(h.polls()).toBe(polls + 1);
    expect(h.renewals()).toBe(renewals);
    expect(h.edges.slice(-2).map(e => e.acceptedAnswers)).toEqual([1, 1]);
  } finally { await h.controller.leave(); }
});
