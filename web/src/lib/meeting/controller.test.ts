import { describe, expect, test } from "bun:test";
import { ATTEMPT_TTL_MS, MeetingController, RELAY_RETRY_MS, type MeetingPhase } from "./controller";
import type { EdgeOptions, EdgeState, MeetingEdgeLike } from "./edge";
import type { MeetingIce } from "./ice";
import { MeetingRpcError, type MeetingRpc, type MeetingSdpRow, type MeetingSnapshot } from "./rpc";
import { encodeWireSdp, sha256Hex } from "./sdp";

const SDP = "v=0\r\nm=audio 9 X 111\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\n";
const OFFER = encodeWireSdp("offer", SDP);
const ANSWER = encodeWireSdp("answer", SDP);
const ME = "5".repeat(64);
const LOW = "1".repeat(64);
const HIGH = "9".repeat(64);

test("访客失去授权心跳时主动关闭已有媒体边", async () => {
  const base = harness();
  base.setMembers([ME, HIGH]);
  const snapshot = await base.rpc.snapshot("room", ME);
  const edges: FakeEdge[] = [];
  // 第一次心跳成功建立媒体边，第二次心跳 RPC 停滞（慢网/冻结）——
  // 授权死线独立计时，越过预算即主动逐出并关闭已有媒体边。
  let stalled = false;
  const controller = new MeetingController({
    rpc: {
      ...base.rpc,
      renew: () => stalled ? new Promise<never>(() => undefined) : base.rpc.snapshot("room", ME),
    },
    fetchIce: async () => ({ direct: [], relay: [], expiresAtMs: Infinity }),
    createEdge: (options) => {
      const edge = new FakeEdge(options);
      edges.push(edge);
      return edge;
    },
    localTrack: () => null,
    randomId: () => ME,
    authorizationLeaseMs: 50,
    autoTick: false,
  });
  await controller.attach(snapshot, Date.now());
  await controller.tick();
  expect(edges).toHaveLength(1);
  stalled = true;
  void controller.tick();
  await Bun.sleep(75);
  expect(controller.view.phase).toBe("removed");
  expect(edges[0]?.closed).toBe(true);
});

class FakeEdge implements MeetingEdgeLike {
  state: EdgeState = "new";
  chatOpen = false;
  sent: string[] = [];
  closed = false;
  constructor(readonly options: EdgeOptions) {}
  get role() {
    return this.options.role;
  }
  get route() {
    return this.options.route;
  }
  async createOffer() {
    return OFFER;
  }
  async acceptOffer() {
    return ANSWER;
  }
  async acceptAnswer() {
    this.state = "connecting";
  }
  async setTrack() {}
  sendChat(text: string) {
    if (!this.chatOpen) return false;
    this.sent.push(text);
    return true;
  }
  close() {
    this.closed = true;
    this.state = "closed";
  }
  connect() {
    this.state = "connected";
    this.options.events.onState("connected");
  }
}

type Harness = {
  controller: MeetingController;
  rpc: MeetingRpc & { offers: MeetingSdpRow[]; answers: MeetingSdpRow[]; posted: unknown[]; ended: boolean; left: boolean };
  edges: FakeEdge[];
  setMembers(members: string[], status?: "open" | "ended"): void;
  terminated: MeetingPhase[];
  clock: { now: number };
};

function harness(ice: MeetingIce = { direct: [], relay: [{ urls: ["turn:t"], username: "u", credential: "c" }], expiresAtMs: 10 ** 13 }, recoverV1Seat = false): Harness {
  let members = [ME];
  let status: "open" | "ended" = "open";
  const clock = { now: 1_000_000 };
  const snapshot = (): MeetingSnapshot => ({
    workspace: "ws",
    room: { id: "room", code: "CODE", host: "user:me", status, version: 1, expires_unix: 0 },
    local_join: ME,
    members: members.map((join) => ({ member: join === ME ? "user:me" : `user:${join[0]}`, join_id: join, lease_expires_unix: 0 })),
    server_unix: 0,
  });
  const rpc = {
    offers: [] as MeetingSdpRow[],
    answers: [] as MeetingSdpRow[],
    posted: [] as unknown[],
    ended: false,
    left: false,
    capability: async () => "meeting_v1",
    create: async () => snapshot(),
    invite: async (_room: string, recipients: string[]) => ({ room: "room", invited: recipients }),
    invitations: async () => [],
    join: async () => snapshot(),
    snapshot: async () => snapshot(),
    renew: async () => snapshot(),
    leave: async () => {
      rpc.left = true;
    },
    end: async () => {
      rpc.ended = true;
    },
    postOffer: async (input: unknown) => {
      rpc.posted.push(input);
      return {} as MeetingSdpRow;
    },
    pollOffers: async () => rpc.offers.splice(0),
    postAnswer: async (input: unknown) => {
      rpc.posted.push(input);
      return {} as MeetingSdpRow;
    },
    pollAnswers: async () => rpc.answers.splice(0),
  };
  const edges: FakeEdge[] = [];
  const terminated: MeetingPhase[] = [];
  let seq = 0;
  const controller = new MeetingController({
    rpc,
    fetchIce: async () => ice,
    createEdge: (options) => {
      const edge = new FakeEdge(options);
      edges.push(edge);
      return edge;
    },
    localTrack: () => null,
    randomId: () => (seq++ === 0 ? ME : String(seq).padStart(64, "a")),
    now: () => clock.now,
    recoverV1Seat,
    onTerminated: (phase) => terminated.push(phase),
    autoTick: false,
  });
  return {
    controller,
    rpc,
    edges,
    terminated,
    clock,
    setMembers(next, nextStatus = "open") {
      members = next;
      status = nextStatus;
    },
  };
}

async function offerRow(from: string, attempt: number, route: "direct" | "relay" = "direct"): Promise<MeetingSdpRow> {
  return {
    workspace: "ws",
    room: "room",
    id: "x",
    sender: "user:1",
    sender_join: from,
    recipient: "user:me",
    recipient_join: ME,
    attempt,
    nonce: "b".repeat(64),
    route,
    offer: OFFER,
    offer_hash: await sha256Hex(OFFER),
    answer: null,
    answer_hash: null,
    expires_unix: 0,
    server_unix: 0,
  };
}

describe("Web 会议状态机（V1 网状房间）", () => {
  test("较小 join_id 发起：首轮 Direct offer，answer 校验 nonce/哈希后接受", async () => {
    const h = harness();
    await h.controller.create();
    h.setMembers([ME, HIGH]);
    await h.controller.tick();
    expect(h.edges).toHaveLength(1);
    expect(h.edges[0]!.role).toBe("offerer");
    const posted = h.rpc.posted[0] as { attempt: number; route: string; nonce: string; offerHash: string; peerJoinId: string };
    expect(posted).toMatchObject({ attempt: 1, route: "direct", peerJoinId: HIGH });
    // 伪造的 answer（nonce 不符）被忽略。
    const row = { ...(await offerRow(ME, 1)), sender_join: ME, recipient_join: HIGH, nonce: posted.nonce, offer_hash: posted.offerHash, answer: ANSWER, answer_hash: await sha256Hex(ANSWER) };
    h.rpc.answers.push({ ...row, nonce: "c".repeat(64) });
    await h.controller.tick();
    expect(h.edges[0]!.state).toBe("new");
    h.rpc.answers.push(row);
    await h.controller.tick();
    expect(h.edges[0]!.state).toBe("connecting");
    h.edges[0]!.connect();
    expect(h.controller.view.peers[0]!.status).toBe("direct");
  });

  test("较大 join_id 只应答，Direct 超时后由发起方改走 Relay", async () => {
    const h = harness();
    await h.controller.join("CODE");
    h.setMembers([LOW, ME]);
    await h.controller.tick();
    expect(h.edges).toHaveLength(0);
    h.rpc.offers.push(await offerRow(LOW, 1));
    await h.controller.tick();
    expect(h.edges[0]!.role).toBe("answerer");
    expect(h.rpc.posted[0]).toMatchObject({ attempt: 1, peerJoinId: LOW });
    // 旧轮次 offer 不会重复应答。
    h.rpc.offers.push(await offerRow(LOW, 1));
    await h.controller.tick();
    expect(h.edges).toHaveLength(1);

    const offerer = harness();
    await offerer.controller.create();
    offerer.setMembers([ME, HIGH]);
    await offerer.controller.tick();
    offerer.clock.now += ATTEMPT_TTL_MS;
    await offerer.controller.tick();
    expect(offerer.edges[0]!.closed).toBe(true);
    offerer.clock.now += RELAY_RETRY_MS;
    await offerer.controller.tick();
    expect(offerer.edges[1]!.route).toBe("relay");
    expect(offerer.edges[1]!.options.iceServers[0]).toMatchObject({ username: "u" });
    expect(offerer.rpc.posted[1]).toMatchObject({ attempt: 2, route: "relay" });
  });

  test("没有托管 TURN 时不接受 Relay offer，也不使用公共 TURN", async () => {
    const h = harness({ direct: [], relay: [], expiresAtMs: 10 ** 13 });
    await h.controller.join("CODE");
    h.setMembers([LOW, ME]);
    h.rpc.offers.push(await offerRow(LOW, 2, "relay"));
    await h.controller.tick();
    expect(h.edges).toHaveLength(0);
  });

  test("成员离开在下一次快照即关闭对应边", async () => {
    const h = harness();
    await h.controller.create();
    h.setMembers([ME, HIGH]);
    await h.controller.tick();
    h.setMembers([ME]);
    await h.controller.tick();
    expect(h.edges[0]!.closed).toBe(true);
    expect(h.controller.view.peers).toHaveLength(0);
  });

  test("主持人结束、被移出或会议失效都立即关闭所有边并释放设备", async () => {
    const ended = harness();
    await ended.controller.create();
    ended.setMembers([ME, HIGH]);
    await ended.controller.tick();
    ended.setMembers([ME, HIGH], "ended");
    await ended.controller.tick();
    expect(ended.controller.view.phase).toBe("ended");
    expect(ended.edges[0]!.closed).toBe(true);
    expect(ended.terminated).toEqual(["ended"]);

    const removed = harness();
    await removed.controller.create();
    removed.setMembers([HIGH]);
    await removed.controller.tick();
    expect(removed.terminated).toEqual(["removed"]);

    const gone = harness();
    await gone.controller.create();
    gone.rpc.renew = async () => {
      throw new MeetingRpcError("not_found");
    };
    await gone.controller.tick();
    expect(gone.terminated).toEqual(["removed"]);
  });

  test("散会过程中房间先失效，主持人看到的仍是会议已结束", async () => {
    const h = harness();
    await h.controller.create();
    h.rpc.renew = async () => {
      throw new MeetingRpcError("not_found");
    };
    h.rpc.end = async () => {
      await h.controller.tick();
    };
    await h.controller.end();
    expect(h.controller.view.phase).toBe("ended");
    expect(h.terminated).toEqual(["ended"]);
  });

  test("瞬时信令错误在下一轮轮询成功或媒体边连通后撤下", async () => {
    const h = harness();
    await h.controller.create();
    const pollOffers = h.rpc.pollOffers;
    h.rpc.pollOffers = async () => {
      throw new Error("socket closed");
    };
    await h.controller.tick();
    expect(h.controller.view.error).toBe("会议服务异常");
    h.rpc.pollOffers = pollOffers;
    await h.controller.tick();
    expect(h.controller.view.error).toBeNull();

    const c = harness();
    await c.controller.create();
    c.setMembers([ME, HIGH]);
    await c.controller.tick();
    c.rpc.pollOffers = async () => {
      throw new Error("socket closed");
    };
    await c.controller.tick();
    expect(c.controller.view.error).toBe("会议服务异常");
    c.edges[0]!.connect();
    expect(c.controller.view.error).toBeNull();
  });

  test("主持人散会与普通离会都发送信令且只终止一次", async () => {
    const h = harness();
    await h.controller.create();
    expect(h.controller.view.isHost).toBe(true);
    await h.controller.end();
    expect(h.rpc.ended).toBe(true);
    await h.controller.leave();
    expect(h.rpc.left).toBe(false);
    expect(h.terminated).toEqual(["ended"]);

    const l = harness();
    await l.controller.join("CODE");
    await l.controller.leave();
    expect(l.rpc.left).toBe(true);
    expect(l.terminated).toEqual(["left"]);
  });

  test("关闭麦克风与摄像头也可邀请团队成员，聊天送达已打开 chat-v1 的边", async () => {
    const h = harness();
    await h.controller.create();
    expect(await h.controller.invite(["9"])).toEqual(["9"]);
    h.setMembers([ME, HIGH]);
    await h.controller.tick();
    expect(h.controller.sendChat("你好")).toBe(0);
    h.edges[0]!.chatOpen = true;
    h.edges[0]!.options.events.onChatOpen();
    expect(h.controller.sendChat("  第二条 ")).toBe(1);
    expect(h.edges[0]!.sent).toEqual(["第二条"]);
    h.edges[0]!.options.events.onChat("收到");
    expect(h.controller.view.chat.map((c) => [c.self, c.text])).toEqual([
      [true, "你好"],
      [true, "第二条"],
      [false, "收到"],
    ]);
  });

  test("入会失败进入 failed 并给出中文错误", async () => {
    const h = harness();
    h.rpc.join = async () => {
      throw new MeetingRpcError("not_found");
    };
    await expect(h.controller.join("BAD")).rejects.toThrow();
    expect(h.controller.view.phase).toBe("failed");
    expect(h.controller.view.error).toContain("会议不存在");
  });
});

test("Mesh→switching：关闭旧边、等设备释放才确认；保持房间租约；取消后重建 Mesh", async () => {
  const base = harness(); base.setMembers([ME, HIGH]);
  const read = base.rpc.snapshot;
  let state: NonNullable<MeetingSnapshot["media"]> = { topology: "mesh", generation: 0, recording: false, interrupted: false, stopped: false };
  base.rpc.renew = async (room, join) => ({ ...await read(room, join), media: state });
  const edges: FakeEdge[] = []; const acks: number[] = []; let release!: () => void;
  const c = new MeetingController({ rpc: base.rpc, fetchIce: async () => ({ direct:[], relay:[], expiresAtMs:1e15 }),
    createEdge: o => { const e = new FakeEdge(o); edges.push(e); return e; }, localTrack: () => null, randomId: () => ME, autoTick:false,
    releaseForHandoff: () => new Promise(r => { release = r; }), acknowledgeHandoff: async (_, __, gen) => { acks.push(gen); } });
  await c.create(); await c.tick(); expect(edges.length).toBe(1);
  state = { ...state, topology: "switching", generation: 1 };
  await c.tick(); expect(edges[0]!.closed).toBe(true); expect(acks).toEqual([]); expect(base.rpc.left).toBe(false);
  release(); await Promise.resolve(); await c.tick(); expect(acks[0]).toBe(1); expect(edges.length).toBe(1);
  await new Promise(r => setTimeout(r, 0)); await c.tick(); expect(acks.length).toBeGreaterThan(1);
  state = { ...state, topology: "mesh", generation: 2 };
  await c.tick(); expect(edges.length).toBe(2); expect(base.rpc.left).toBe(false);
  await c.leave(); expect(base.rpc.left).toBe(true);
});

test.each([0, 2])("请求预算：捎带下稳态每轮恰好一次心跳且慢速，10 分钟会议在上限内（Answer 延后 %i 个快照）", async (deferAnswerSnapshots) => {
  // 压缩 100 倍（fast 15ms / steady 100ms / warmup 150ms ↔ 生产 1.5s/10s/15s），真实计时器驱动。
  // 生产等比结论：稳态 6 次/分钟/人；10 分钟三人会议 ≈ 每人 60 心跳 + 热身突发 ~10 次，
  // 远低旧设计（每秒级双循环）——本测试用计数器断言压缩后的同比例上限。
  const base = harness();
  base.setMembers([ME, HIGH]);
  const counts = { snapshot: 0, pollOffers: 0, pollAnswers: 0, postOffer: 0, other: 0 };
  const answerRows: MeetingSdpRow[] = [];
  let heldSnapshots = 0;
  const rpc = {
    ...base.rpc,
    renew: async () => {
      // 固定按快照数推迟 Answer；无需碰巧将一次异步回包卡在某个毫秒。
      const hold = answerRows.length > 0 && heldSnapshots < deferAnswerSnapshots;
      if (hold) heldSnapshots++;
      return {
        ...(await base.rpc.snapshot("room", ME)),
        offers: [] as MeetingSdpRow[],
        answers: hold ? [] : answerRows.splice(0),
      };
    },
    pollOffers: async () => { counts.pollOffers++; return []; },
    pollAnswers: async () => { counts.pollAnswers++; return []; },
    postOffer: async (input: Parameters<MeetingRpc["postOffer"]>[0]) => {
      counts.postOffer++;
      const row = {
        ...(await offerRow(ME, input.attempt)), sender_join: ME, recipient_join: input.peerJoinId,
        nonce: input.nonce, offer_hash: input.offerHash, answer: ANSWER, answer_hash: await sha256Hex(ANSWER),
      };
      answerRows.push(row);
      return {} as MeetingSdpRow;
    },
  };
  const counting = new Proxy(rpc, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "renew") return async (...args: unknown[]) => { counts.snapshot++; return (value as CallableFunction)(...args); };
      return value;
    },
  });
  const edges: FakeEdge[] = [];
  const controller = new MeetingController({
    rpc: counting as MeetingRpc,
    fetchIce: async () => ({ direct: [], relay: [], expiresAtMs: Infinity }),
    createEdge: (options) => {
      const edge = new FakeEdge(options);
      edges.push(edge);
      return edge;
    },
    localTrack: () => null,
    randomId: () => ME,
    autoTick: true,
    intervals: { fastMs: 15, steadyMs: 100, warmupMs: 150 },
  });
  try {
    await controller.create();
    // 创建边不是连通：先等真实协商路径把 Answer 应用到 FakeEdge（new → connecting），
    // 再模拟浏览器的 connected 事件。若信令停滞，限时失败，不得伪造连通。
    const deadline = performance.now() + 2_000;
    while (edges[0]?.state !== "connecting" && performance.now() < deadline) await Bun.sleep(5);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.state).toBe("connecting");
    expect(heldSnapshots).toBe(deferAnswerSnapshots);
    edges[0]!.connect();
    expect(controller.view.peers[0]?.status).toBe("direct");

    // 保留真实计时器、热身及 500ms 稳态预算；不能靠放宽门槛掩盖请求放大。
    await Bun.sleep(200);
    counts.snapshot = 0; counts.pollOffers = 0; counts.pollAnswers = 0;
    await Bun.sleep(500);
    console.info("MEETING_HEARTBEAT_BUDGET", { heldSnapshots, snapshots: counts.snapshot,
      pollOffers: counts.pollOffers, pollAnswers: counts.pollAnswers, edge: edges[0]!.state });
    expect(counts.snapshot).toBeGreaterThanOrEqual(3);
    expect(counts.snapshot).toBeLessThanOrEqual(7);
    expect(counts.pollOffers).toBe(0);
    expect(counts.pollAnswers).toBe(0);
    expect(counts.postOffer).toBe(1);
    expect(controller.view.peers[0]?.status).toBe("direct");
  } finally {
    // 即使断言失败也停止真实心跳链，避免污染后续用例。
    await controller.leave();
  }
});

test("长时浸泡：3 小时等比心跳链全程存活，故障窗自愈，预算守得住", async () => {
  // 手动时钟驱动 1080 次稳态心跳（生产等比 3h × 6/min），零真实等待。
  // 覆盖「主持人长时间会议不掉线」的客户端侧：时钟推进不衰减、瞬时 RPC 失败不致命、
  // 连续 40s 失败窗（< 45s 租约）后自动恢复、全程稳态零信令轮询。
  const base = harness();
  base.setMembers([ME, HIGH]);
  const counts = { snapshot: 0, pollOffers: 0, pollAnswers: 0, failed: 0 };
  let failUntil = -1;
  let answerRows: MeetingSdpRow[] = [];
  const rpc = {
    ...base.rpc,
    renew: async () => {
      counts.snapshot++;
      if (base.clock.now < failUntil) { counts.failed++; throw new Error("network stalled"); }
      return {
        ...(await base.rpc.snapshot("room", ME)),
        offers: [] as MeetingSdpRow[],
        answers: answerRows.splice(0),
      };
    },
    pollOffers: async () => { counts.pollOffers++; return []; },
    pollAnswers: async () => { counts.pollAnswers++; return []; },
    postOffer: async (input: Parameters<MeetingRpc["postOffer"]>[0]) => {
      const row = {
        ...(await offerRow(ME, input.attempt)), sender_join: ME, recipient_join: input.peerJoinId,
        nonce: input.nonce, offer_hash: input.offerHash, answer: ANSWER, answer_hash: await sha256Hex(ANSWER),
      };
      answerRows.push(row);
      return {} as MeetingSdpRow;
    },
  };
  const edges: FakeEdge[] = [];
  const controller = new MeetingController({
    rpc: rpc as unknown as MeetingRpc,
    fetchIce: async () => ({ direct: [], relay: [], expiresAtMs: Infinity }),
    createEdge: (options) => {
      const edge = new FakeEdge(options);
      edges.push(edge);
      return edge;
    },
    localTrack: () => null,
    randomId: () => ME,
    now: () => base.clock.now,
    autoTick: false,
  });
  await controller.create();
  // 与真实浏览器顺序一致：offer 投递 → Answer 捎带并应用 → 连通。
  for (let i = 0; i < 6 && edges[0]?.state !== "connecting"; i++) await controller.tick();
  expect(edges).toHaveLength(1);
  expect(edges[0]!.state).toBe("connecting");
  edges[0]!.connect();
  expect(controller.view.peers[0]?.status).toBe("direct");
  // 推过热身期进入稳态。
  base.clock.now += 20_000;
  await controller.tick();
  const warmupSnapshots = counts.snapshot;
  // 稳态浸泡：1080 次心跳 = 生产 3 小时。中途第 500 次起注入 40s 连续失败窗。
  let recoveryTick = -1;
  for (let i = 1; i <= 1080; i++) {
    base.clock.now += 10_000;
    if (i === 500) failUntil = base.clock.now + 40_000;
    await controller.tick();
    if (i === 504) {
      // 失败窗内（4 次心跳失败）控制器必须存活——成员无授权死线，瞬时故障不致命。
      expect(controller.view.phase).toBe("live");
    }
    if (i >= 505 && recoveryTick < 0 && counts.snapshot - warmupSnapshots - counts.failed > 500) recoveryTick = i;
  }
  // 全程存活：未终止、未进 failed/removed。
  expect(controller.view.phase).toBe("live");
  expect(base.terminated).toEqual([]);
  // 预算：稳态心跳 1:1（每次 tick 恰好一次 snapshot），仅同一条已连通边，零信令轮询。
  expect(counts.snapshot - warmupSnapshots).toBe(1080);
  expect(edges).toHaveLength(1);
  expect(controller.view.peers[0]?.status).toBe("direct");
  expect(counts.pollOffers).toBe(0);
  expect(counts.pollAnswers).toBe(0);
  // 失败窗 4 次（500-503 各一次，clock 推进 10s/次，40s 窗），之后恢复——失败次数有界。
  expect(counts.failed).toBeGreaterThanOrEqual(3);
  expect(counts.failed).toBeLessThanOrEqual(5);
  expect(recoveryTick).toBeGreaterThan(0);
  await controller.leave();
});

test("日常会议跨过两次 45 秒租期仍在会，每轮只续租一次", async () => {
  const h = harness();
  const read = h.rpc.snapshot;
  let until = h.clock.now + 45_000;
  let renewals = 0;
  h.rpc.renew = async (room, join) => {
    if (h.clock.now >= until) throw new MeetingRpcError("expired");
    until = h.clock.now + 45_000;
    renewals++;
    return read(room, join);
  };
  await h.controller.create();
  for (let i = 0; i < 10; i++) {
    h.clock.now += 10_000;
    await h.controller.tick();
  }
  expect(renewals).toBe(10);
  expect(h.controller.view.phase).toBe("live");
  h.clock.now += 46_000;
  await h.controller.tick();
  expect(h.controller.view.phase).toBe("ended");
});

test("V1 短睡后按原会议号重新授权，离开后不会复活", async () => {
  const h = harness(undefined, true);
  await h.controller.create();
  h.rpc.renew = async () => { throw new MeetingRpcError("not_found"); };
  let calls = 0;
  h.rpc.join = async (code, join) => {
    calls++;
    expect(code).toBe("CODE");
    expect(join).not.toBe(ME);
    h.setMembers([join, HIGH]);
    return { ...await h.rpc.snapshot("room", join), local_join: join };
  };
  h.clock.now += 52_000;
  await h.controller.tick();
  expect(h.controller.view.phase).toBe("live");
  expect(h.controller.view.peers).toHaveLength(1);
  await h.controller.leave();
  h.clock.now += 60_000;
  h.controller.wake();
  await h.controller.tick();
  expect(calls).toBe(1);
  expect(h.controller.view.phase).toBe("left");
});

test("V1 明确拒绝、正常移除或长时间挂起不自动重入", async () => {
  for (const [gap, code] of [[50_000, "denied"], [1_000, "not_found"], [180_000, "expired"]] as const) {
    const h = harness(undefined, true);
    await h.controller.create();
    h.rpc.renew = async () => { throw new MeetingRpcError(code); };
    let joins = 0;
    h.rpc.join = async () => { joins++; throw new MeetingRpcError("denied"); };
    h.clock.now += gap;
    await h.controller.tick();
    expect(joins).toBe(0);
  }
});

test.each([false, true])("中继同伴更换席位，保留直连首轮并限制快速重试次数，过期=%s", async (expired) => {
  const h = harness(undefined, true);
  await h.controller.create();
  h.setMembers([ME, HIGH]);
  await h.controller.tick();
  h.clock.now += ATTEMPT_TTL_MS;
  await h.controller.tick();
  h.clock.now += RELAY_RETRY_MS;
  await h.controller.tick();
  h.edges[1]!.connect();
  h.setMembers([ME]);
  await h.controller.tick();
  h.clock.now += expired ? 160_000 : 40_000;
  h.setMembers([ME, "9" + "8".repeat(63)]);
  await h.controller.tick();
  expect(h.edges[2]!.route).toBe("direct");
  h.clock.now += 5_000;
  await h.controller.tick();
  expect(h.edges[2]!.closed).toBe(!expired);
  if (expired) return;
  h.clock.now += RELAY_RETRY_MS;
  await h.controller.tick();
  expect(h.edges[3]!.route).toBe("relay");
  h.edges[3]!.options.events.onState("failed");
  h.clock.now += RELAY_RETRY_MS;
  await h.controller.tick();
  expect(h.edges[4]!.route).toBe("relay");
  h.edges[4]!.options.events.onState("failed");
  h.clock.now += RELAY_RETRY_MS;
  await h.controller.tick();
  expect(h.edges).toHaveLength(5);
});

test("复网唤醒立即替换停滞的续租，迟到的旧快照不能覆盖新状态", async () => {
  const h = harness(undefined, true);
  await h.controller.create();
  const snapshot = await h.rpc.snapshot("room", ME);
  let finish!: (snapshot: MeetingSnapshot) => void;
  let calls = 0;
  h.rpc.renew = async () => ++calls === 1 ? new Promise((resolve) => { finish = resolve; }) : snapshot;
  const stalled = h.controller.tick();
  h.clock.now += 1000;
  h.controller.wake(true);
  await stalled;
  expect(calls).toBe(2);
  finish({ ...snapshot, members: [] });
  await Bun.sleep(1);
  expect(h.controller.view.phase).toBe("live");
  h.controller.wake(true);
  expect(calls).toBe(2);
});

test("仅已连通的成员断开时提示重连，换席后保留，媒体恢复后消失", async () => {
  const h = harness(undefined, true);
  await h.controller.create();
  h.setMembers([ME, HIGH]);
  await h.controller.tick();
  const notice = () => h.controller.view.peers[0]?.reconnecting;
  expect(notice()).toBe(false);
  h.edges[0]!.connect();
  h.edges[0]!.state = "connecting";
  h.edges[0]!.options.events.onState("connecting");
  expect(notice()).toBe(true);
  h.setMembers([ME, "9" + "8".repeat(63)]);
  await h.controller.tick();
  expect(notice()).toBe(true);
  h.edges[1]!.connect();
  expect(notice()).toBe(false);
});

async function interruptedPeer() {
  const h = harness(undefined, true);
  const read = h.rpc.renew;
  h.rpc.renew = async (room, join) => {
    const value = await read(room, join);
    return { ...value, server_unix: h.clock.now / 1000,
      members: value.members.map(m => ({ ...m, lease_expires_unix: 1036 })) };
  };
  await h.controller.create();
  h.setMembers([ME, HIGH]);
  await h.controller.tick();
  const edge = h.edges[0]!;
  edge.connect();
  return { h, edge, interrupt() {
    edge.state = "connecting";
    edge.options.events.onState("connecting");
  } };
}

test("短断恢复清除提示，主动离开时不误报重连", async () => {
  const { h, edge, interrupt } = await interruptedPeer();
  interrupt();
  expect(h.controller.view.peers[0]?.reconnecting).toBe(true);
  h.clock.now += 3000;
  edge.connect();
  expect(h.controller.view.peers[0]?.reconnecting).toBe(false);
  edge.options.events.onLeave?.();
  interrupt();
  expect(h.controller.view.peers[0]?.reconnecting).toBe(false);
  h.setMembers([ME]);
  await h.controller.tick();
  expect(h.controller.view.absent).toEqual([{ member: "user:9", reconnecting: false }]);
});

test("40 秒断网跨过席位到期，换席建连前后连续展示且不占席", async () => {
  const { h, interrupt } = await interruptedPeer();
  const visible: boolean[] = [];
  interrupt();
  const stop = h.controller.subscribe(v => visible.push(
    v.peers.some(p => p.reconnecting) || !!v.absent?.some(p => p.reconnecting)));
  h.clock.now += 37_000;
  h.setMembers([ME]);
  await h.controller.tick();
  expect(h.controller.view.peers).toHaveLength(0);
  expect(h.controller.view.memberCount).toBe(1);
  expect(h.controller.view.absent).toEqual([{ member: "user:9", reconnecting: true }]);
  h.clock.now += 3000;
  h.setMembers([ME, "9" + "6".repeat(63)]);
  await h.controller.tick();
  expect(h.controller.view.absent).toEqual([]);
  expect(visible.length).toBeGreaterThan(1);
  expect(visible.every(Boolean)).toBe(true);
  h.edges.at(-1)!.connect();
  expect(visible.at(-1)).toBe(false);
  stop();
});

test("席位未到期即消失，旧客户端未发离开标记也直接显示离开", async () => {
  const { h } = await interruptedPeer();
  h.setMembers([ME]);
  await h.controller.tick();
  expect(h.controller.view.absent?.[0]?.reconnecting).toBe(false);
});

test("失联后一直未返回，50 秒转为已离开并自动清除", async () => {
  const { h, interrupt } = await interruptedPeer();
  interrupt();
  h.setMembers([ME]);
  h.clock.now += 40_000;
  await h.controller.tick();
  expect(h.controller.view.absent?.[0]?.reconnecting).toBe(true);
  h.clock.now += 10_000;
  await h.controller.tick();
  expect(h.controller.view.absent?.[0]?.reconnecting).toBe(false);
  h.clock.now += 12_000;
  await h.controller.tick();
  expect(h.controller.view.absent).toEqual([]);
});

test("主动离开先通知已连接的同伴，再关闭媒体和释放席位", async () => {
  const { h, edge } = await interruptedPeer();
  let sent = 0;
  Object.assign(edge, { notifyLeave() {
    expect(edge.closed).toBe(false);
    sent++;
  } });
  await h.controller.leave();
  expect(sent).toBe(1);
  expect(edge.closed).toBe(true);
  expect(h.rpc.left).toBe(true);
});

test("关页通知不能代替服务端确认，刷新后相同席位继续在会", async () => {
  const { h, edge } = await interruptedPeer();
  edge.options.events.onLeave?.();
  await h.controller.tick();
  expect(h.controller.view.memberCount).toBe(2);
  expect(h.controller.view.absent).toEqual([]);
  h.clock.now += 7000;
  edge.state = "connecting";
  edge.options.events.onState("connecting");
  expect(h.controller.view.peers[0]?.reconnecting).toBe(true);
  edge.connect();
  expect(h.controller.view.peers[0]?.reconnecting).toBe(false);
});

test("刷新复用原席位并递增协商序号，不增加参会人", async () => {
  const h = harness(undefined, true);
  h.setMembers([ME, HIGH]);
  const joins: string[] = [];
  h.rpc.join = async (_, join) => { joins.push(join); return h.rpc.snapshot("room", join); };
  await h.controller.join("CODE", { join: ME, attempt: 4 });
  await h.controller.tick();
  expect(joins).toEqual([ME]);
  expect(h.controller.view.memberCount).toBe(2);
  expect(h.rpc.posted[0]).toMatchObject({ attempt: 5, route: "direct" });
});

test("点击离开后立即关闭页面只提交一次，直接关页交给延迟任务", async () => {
  for (const clicked of [true, false]) {
    const h = harness(undefined, true);
    let deferred = 0, immediate = 0;
    h.rpc.leave = async () => { immediate++; };
    const c = new MeetingController({
      rpc: h.rpc, recoverV1Seat: true, autoTick: false,
      deferPageExit(room, join) {
        expect(room.id).toBe("room");
        expect(join).toBe(ME);
        deferred++;
        return true;
      },
      randomId: () => ME, localTrack: () => null,
      createEdge: options => new FakeEdge(options),
      fetchIce: async () => ({ direct: [], relay: [], expiresAtMs: Infinity }),
    });
    await c.create();
    if (clicked) void c.leave();
    c.leaveOnUnload();
    await c.leave();
    expect([immediate, deferred]).toEqual(clicked ? [1, 0] : [0, 1]);
  }
});
