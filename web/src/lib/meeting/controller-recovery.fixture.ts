import assert from "node:assert/strict";
import { MeetingController, type MeetingControllerDeps } from "./controller";
import type { EdgeOptions, EdgeState, MeetingEdgeLike } from "./edge";
import { MeetingRpcError, type MeetingRpc, type MeetingSdpRow, type MeetingSnapshot, type PostAnswerInput, type PostOfferInput } from "./rpc";
import { encodeWireSdp, sha256Hex } from "./sdp";

const SDP = "v=0\r\nm=audio 9 X 111\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:fixture\r\na=ice-pwd:fixture\r\n";
const OFFER = encodeWireSdp("offer", SDP);
const ANSWER = encodeWireSdp("answer", SDP);
export const SELF = "1".repeat(64);
export const PEER = "5".repeat(64);
export const THIRD = "9".repeat(64);

class RecoveryEdge implements MeetingEdgeLike {
  state: EdgeState = "new";
  chatOpen = false;
  acceptedAnswers = 0;
  constructor(readonly options: EdgeOptions) {}
  get role() { return this.options.role; }
  get route() { return this.options.route; }
  async createOffer() { return OFFER; }
  async acceptOffer() { return ANSWER; }
  async acceptAnswer() { this.acceptedAnswers++; this.state = "connecting"; }
  async setTrack() {}
  sendChat() { return false; }
  close() { this.state = "closed"; }
  connect() { this.state = "connected"; this.options.events.onState("connected"); }
  fail() { this.state = "failed"; this.options.events.onState("failed"); }
}

export function recoveryHarness(local = SELF, others = [PEER], opts: Partial<MeetingControllerDeps> = {}) {
  const clock = { now: 1_000_000 };
  let seats = [local, ...others];
  let status: MeetingSnapshot["room"]["status"] = "open";
  const posted: { at: number; input: PostOfferInput }[] = [];
  const answered: { at: number; input: PostAnswerInput }[] = [];
  const incoming: MeetingSdpRow[] = [];
  const answers: MeetingSdpRow[] = [];
  const edges: RecoveryEdge[] = [];
  let failNextCreation = false;
  let renewCount = 0;
  let epochs: Map<string, number> | undefined;
  const renewalMarkers: (number | undefined)[] = [];
  let seq = 0;
  const snapshot = (): MeetingSnapshot => ({
    workspace: "fixture",
    room: { id: "fixture-room", code: "FIXTURE", host: "user:1", status, version: 1, expires_unix: 100_000 },
    local_join: local,
    members: seats.map((join) => ({ member: `user:${join[0]}`, join_id: join, lease_expires_unix: Math.floor(clock.now / 1000) + 45 })),
    server_unix: Math.floor(clock.now / 1000),
    ...(epochs ? { recovery_epochs: seats.map(join_id => ({ join_id, epoch: epochs?.get(join_id) ?? 0 })) } : {}),
  });
  const rpc: MeetingRpc = {
    capability: async () => "meeting_v1",
    create: async () => snapshot(),
    join: async () => snapshot(),
    invite: async () => ({ room: "fixture-room", invited: [] }),
    invitations: async () => [],
    snapshot: async () => snapshot(),
    renew: async (_room, _join, marker) => { renewCount++; renewalMarkers.push(marker); return snapshot(); },
    leave: async () => {},
    end: async () => {},
    postOffer: async input => { posted.push({ at: clock.now, input }); return {} as MeetingSdpRow; },
    postAnswer: async input => { answered.push({ at: clock.now, input }); return {} as MeetingSdpRow; },
    pollOffers: async () => incoming.splice(0),
    pollAnswers: async () => answers.splice(0),
  };
  const controller = new MeetingController({
    rpc, fetchIce: async () => ({ direct: [], relay: [{ urls: ["turn:fixture.invalid"], username: "fixture", credential: "fixture" }], expiresAtMs: Infinity }),
    createEdge: options => {
      if (failNextCreation) { failNextCreation = false; throw new Error("fixture edge creation failed"); }
      const edge = new RecoveryEdge(options); edges.push(edge); return edge;
    },
    localTrack: () => null, randomId: () => (++seq).toString(16).padStart(64, "0"),
    now: () => clock.now, recoverV1Seat: true, autoTick: false, ...opts,
  });
  return {
    clock, controller, rpc, snapshot, posted, answered, incoming, answers, edges,
    renewals: () => renewCount,
    renewalMarkers,
    failNextCreation() { failNextCreation = true; },
    setEpochs(values: [string, number][]) { epochs = new Map(values); },
    setMembers(next: string[], nextStatus: typeof status = "open") { seats = next; status = nextStatus; },
    setLocal(next: string) { local = next; seats[0] = next; },
    async tick(at?: number) { if (at !== undefined) clock.now = at; await controller.tick(); },
    async establishRelay() {
      await controller.attach(snapshot(), clock.now);
      await controller.tick();
      for (const edge of [...edges]) edge.fail();
      clock.now += 2000;
      await controller.tick();
      // Answer the actual generated relay offers before simulating connected media.
      for (const { input } of posted.filter(p => p.input.route === "relay")) answers.push(await answerFor(input));
      await controller.tick();
      for (const edge of edges.filter(e => e.route === "relay")) edge.connect();
      return clock.now;
    },
  };
}

export async function answerFor(input: PostOfferInput): Promise<MeetingSdpRow> {
  return {
    workspace: "fixture", room: input.room, id: "fixture-wire", sender: `user:${input.joinId[0]}`, recipient: `user:${input.peerJoinId[0]}`,
    sender_join: input.joinId, recipient_join: input.peerJoinId, attempt: input.attempt, nonce: input.nonce,
    route: input.route, offer: input.offer, offer_hash: input.offerHash, answer: ANSWER, answer_hash: await sha256Hex(ANSWER),
    expires_unix: 100_000, server_unix: 1000,
  };
}

export async function reproduceOldWait() {
  const h = recoveryHarness();
  const t = await h.establishRelay();
  h.edges.at(-1)!.fail();
  await h.tick(t + 15_000);
  // The peer becomes reachable at +40s. Without an extension to the renewal
  // snapshot the real controller still waits out the previous negotiation.
  await h.tick(t + 40_000);
  await h.tick(t + 49_999);
  await h.tick(t + 50_000);
  await h.tick(t + 64_999);
  const before = h.posted.length;
  await h.tick(t + 65_000);
  return { offers: h.posted.map(({ at, input }) => ({ ms: at - t, attempt: input.attempt, route: input.route })), before,
    recoveredAtMs: 40_000, nextOfferMs: h.posted.at(-1)!.at - t, waitMs: h.posted.at(-1)!.at - t - 40_000 };
}

async function pendingRelay(others = [PEER], opts: Partial<MeetingControllerDeps> = {}) {
  const h = recoveryHarness(SELF, others, opts);
  h.setEpochs([]);
  const t = await h.establishRelay();
  for (const edge of h.edges.filter(e => e.state === "connected")) edge.fail();
  await h.tick(t + 15_000);
  return { h, t };
}

export const recoveryCases = {
  async legacyWait() {
    const result = await reproduceOldWait();
    assert.equal(result.before, 3);
    assert.equal(result.waitMs, 25_000);
    assert.deepEqual(result.offers.slice(-2), [{ ms: 15_000, attempt: 3, route: "relay" }, { ms: 65_000, attempt: 4, route: "relay" }]);
    return result;
  },
  async sameSeatAndLateAnswer() {
    const { h, t } = await pendingRelay();
    const old = h.edges.at(-1)!;
    const oldRow = await answerFor(h.posted.at(-1)!.input);
    h.answers.push(oldRow);
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 40_000);
    assert.equal(old.state, "closed");
    assert.equal(old.acceptedAnswers, 0);
    assert.equal(h.posted.length, 4);
    assert.equal(h.posted.at(-1)!.at - t, 40_000);
    assert.equal(h.posted.at(-1)!.input.attempt, 4);
    assert.equal(h.posted.at(-1)!.input.route, "relay");
    const next = h.edges.at(-1)!;
    assert.notEqual(h.posted[2]!.input.nonce, h.posted[3]!.input.nonce);
    await h.tick(t + 41_000);
    assert.equal(next.acceptedAnswers, 0);
    const fresh = await answerFor(h.posted.at(-1)!.input);
    h.answers.push({ ...fresh, nonce: oldRow.nonce }, oldRow, fresh);
    await h.tick(t + 42_000);
    assert.equal(next.acceptedAnswers, 1);
    next.connect();
    assert.equal(h.controller.view.peers[0]!.status, "relay");
    assert.equal(h.posted.length, 4);
    return { recoveryAt: 40_000, nextOfferAt: h.posted[3]!.at - t, waitMs: 0, attempts: h.posted.map(x => x.input.attempt), oldAccepted: old.acceptedAnswers, newAccepted: next.acceptedAnswers };
  },
  async bothEndpointsAndNewRecoveryAfterConnected() {
    const { h, t } = await pendingRelay();
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 40_000);
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 40_100);
    assert.equal(h.posted.length, 4);
    h.edges.at(-1)!.fail();
    await h.tick(t + 41_000);
    h.setEpochs([[PEER, 0]]); // delayed older receipt
    await h.tick(t + 42_000);
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 55_099);
    assert.equal(h.posted.length, 4);
    await h.tick(t + 55_100); // exact original 15s failure backoff
    assert.equal(h.posted.length, 5);
    assert.equal(h.posted.at(-1)!.input.attempt, 5);
    // The other endpoint's delayed epoch arrives AFTER an ordinary retry has begun.
    h.setEpochs([[PEER, 1], [SELF, 1]]);
    await h.tick(t + 56_000);
    assert.equal(h.posted.length, 5);
    h.setEpochs([[PEER, 2], [SELF, 1]]); // another epoch during continuous media outage: conservative fallback
    await h.tick(t + 66_000);
    assert.equal(h.posted.length, 5);
    h.answers.push(await answerFor(h.posted.at(-1)!.input));
    await h.tick(t + 67_000);
    h.edges.at(-1)!.connect();
    h.edges.at(-1)!.fail();
    await h.tick(t + 82_000);
    assert.equal(h.posted.length, 6);
    h.setEpochs([[PEER, 3], [SELF, 1]]);
    await h.tick(t + 107_000);
    assert.equal(h.posted.length, 7);
    assert.equal(h.posted.at(-1)!.input.attempt, 7);
    return { firstOutageFastOffers: 1, normalRetryAt: h.posted[4]!.at - t, delayedOtherAt: 56_000,
      independentRecoveryAfterConnectedAt: h.posted[6]!.at - t };
  },
  async expiredOfferStillInBackoff() {
    const { h, t } = await pendingRelay();
    await h.tick(t + 50_000);
    assert.equal(h.edges.at(-1)!.state, "closed");
    assert.equal(h.posted.length, 3);
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 60_000);
    assert.equal(h.posted.at(-1)!.at - t, 60_000);
    assert.equal(h.posted.at(-1)!.input.attempt, 4);
    return { oldRetryAt: 65_000, recoveryAt: 60_000, nextOfferAt: h.posted.at(-1)!.at - t };
  },
  async healthyAndNewSeats() {
    const h = recoveryHarness();
    h.setEpochs([[PEER, 8]]); // historical marker on first observation
    const t = await h.establishRelay();
    h.setEpochs([[PEER, 9]]);
    await h.tick(t + 10_000);
    assert.equal(h.posted.length, 2);
    assert.equal(h.edges.at(-1)!.state, "connected");
    h.edges.at(-1)!.fail();
    await h.tick(t + 25_000);
    await h.tick(t + 30_000);
    assert.equal(h.posted.length, 3);
    const replacement = "5" + "6".repeat(63);
    h.setMembers([SELF, replacement]);
    h.setEpochs([[replacement, 7], [PEER, 10]]);
    await h.tick(t + 31_000);
    assert.equal(h.posted.length, 4);
    assert.equal(h.posted.at(-1)!.input.attempt, 1);
    assert.equal(h.posted.at(-1)!.input.peerJoinId, replacement);
    assert.equal(h.posted.at(-1)!.input.route, "direct");
    h.setEpochs([[replacement, 8]]);
    await h.tick(t + 32_000);
    assert.equal(h.posted.length, 4);
    assert.equal(h.edges.at(-1)!.state, "new");
    return { healthyOffers: 2, oldSeatOffers: 3, replacementFirstAttempt: 1, replacementRoute: h.posted.at(-1)!.input.route };
  },
  async directToRelay() {
    const h = recoveryHarness();
    h.setEpochs([]);
    const t = h.clock.now;
    await h.controller.attach(h.snapshot(), t);
    await h.tick();
    h.answers.push(await answerFor(h.posted[0]!.input));
    await h.tick();
    h.edges[0]!.connect();
    h.edges[0]!.fail();
    await h.tick(t + 2_000);
    assert.equal(h.posted[1]!.input.route, "relay");
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 32_000);
    assert.equal(h.posted.length, 3);
    assert.equal(h.posted[2]!.input.route, "relay");
    assert.equal(h.posted[2]!.input.attempt, 3);
    return { routes: h.posted.map(p => p.input.route), nextOfferAt: h.posted[2]!.at - t };
  },
  async independentPeers() {
    const { h, t } = await pendingRelay([PEER, THIRD]);
    assert.equal(h.posted.length, 6);
    h.setEpochs([[PEER, 1]]);
    await h.tick(t + 40_000);
    assert.equal(h.posted.length, 7);
    assert.equal(h.posted[6]!.input.peerJoinId, PEER);
    h.setEpochs([[PEER, 1], [THIRD, 1], [SELF, 1]]);
    await h.tick(t + 41_000);
    assert.equal(h.posted.length, 8);
    assert.equal(h.posted[7]!.input.peerJoinId, THIRD);
    await h.tick(t + 42_000);
    assert.equal(h.posted.length, 8);
    return { firstEdgeFast: h.posted[6]!.input.attempt, secondEdgeFast: h.posted[7]!.input.attempt, offers: h.posted.length };
  },
  async answererDoesNotInitiateAndIgnoresOldOffers() {
    const { h: offerer, t } = await pendingRelay();
    const receiver = recoveryHarness(PEER, [SELF]);
    receiver.setEpochs([]);
    await receiver.controller.attach(receiver.snapshot(), receiver.clock.now);
    const asOffer = async (input: PostOfferInput) => ({ ...await answerFor(input), answer: null, answer_hash: null });
    const old = await asOffer(offerer.posted[2]!.input);
    receiver.incoming.push(old);
    await receiver.tick();
    receiver.edges[0]!.connect();
    receiver.edges[0]!.fail();
    receiver.setEpochs([[SELF, 1], [PEER, 1]]);
    await receiver.tick(receiver.clock.now + 40_000);
    assert.equal(receiver.posted.length, 0);
    assert.equal(receiver.answered.length, 1);
    offerer.setEpochs([[SELF, 1], [PEER, 1]]);
    await offerer.tick(t + 40_000);
    const fresh = await asOffer(offerer.posted.at(-1)!.input);
    receiver.incoming.push(fresh, old);
    await receiver.tick();
    receiver.incoming.push(old);
    await receiver.tick();
    assert.deepEqual(receiver.answered.map(a => a.input.attempt), [3, 4]);
    assert.equal(receiver.posted.length, 0);
    return { answerAttempts: receiver.answered.map(a => a.input.attempt), receiverOffers: receiver.posted.length };
  },
  async renewalMarkerAndLostReply() {
    const h = recoveryHarness(SELF, []);
    h.setEpochs([]);
    const t = h.clock.now;
    await h.controller.attach(h.snapshot(), t);
    const markers: (number | undefined)[] = [];
    let n = 0;
    h.rpc.renew = async (_room, _join, marker) => {
      markers.push(marker);
      n++;
      if (n === 2) throw new MeetingRpcError("unavailable");
      if (n === 3) { h.setEpochs([[SELF, 1]]); throw new MeetingRpcError("unknown"); }
      return h.snapshot();
    };
    await h.tick(t + 10_000);
    await h.tick(t + 30_000);
    await h.tick(t + 40_000);
    await h.tick(t + 41_000);
    await h.tick(t + 45_000);
    assert.deepEqual(markers, [undefined, undefined, 0, 0, undefined]);
    // An ordinary delayed tick without a network signal or renewal failure is not a recovery.
    await h.tick(t + 85_000);
    assert.equal(markers.at(-1), undefined);
    // A long gap followed by an actual network-restored event carries the last
    // observed epoch on the next existing renewal. The repeated event is coalesced.
    h.clock.now = t + 115_000;
    h.controller.wake(true);
    h.controller.wake(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(markers.at(-1), 1);
    assert.equal(markers.filter(m => m === 1).length, 1);
    await h.tick(t + 116_000);
    assert.equal(markers.at(-1), undefined);
    return { markers: markers.map(m => m ?? null), recoveryRenewals: markers.filter(m => m !== undefined).length };
  },
  async fastFailuresUseOriginalBackoff() {
    for (const failure of ["create", "rate_limited"] as const) {
      const { h, t } = await pendingRelay();
      let fastPosts = 0;
      if (failure === "create") h.failNextCreation();
      else {
        const original = h.rpc.postOffer;
        h.rpc.postOffer = async input => {
          if (fastPosts++ === 0) throw new MeetingRpcError("rate_limited");
          return original(input);
        };
      }
      h.setEpochs([[PEER, 1]]);
      await h.tick(t + 40_000);
      assert.equal(h.posted.length, 3);
      assert.equal(h.controller.view.peers[0]!.status, "failed");
      h.setEpochs([[PEER, 1], [SELF, 1]]);
      await h.tick(t + 40_100);
      await h.tick(t + 54_999);
      assert.equal(h.posted.length, 3);
      await h.tick(t + 55_000);
      assert.equal(h.posted.length, 4);
      assert.equal(h.posted[3]!.at - t, 55_000);
      assert.equal(h.posted[3]!.input.attempt, 4);
      assert.equal(h.posted[3]!.input.route, "relay");
      if (failure === "rate_limited") assert.equal(fastPosts, 2);
    }
    return { synchronousAndRateLimited: 2, fallbackWaitMs: 15_000 };
  },
  async interruptedUnmarkedRenewal() {
    const h = recoveryHarness(SELF, []);
    h.setEpochs([]);
    const t = h.clock.now;
    await h.controller.attach(h.snapshot(), t);
    const markers: (number | undefined)[] = [];
    let finish!: (snapshot: MeetingSnapshot) => void;
    h.rpc.renew = async (_room, _join, marker) => {
      markers.push(marker);
      if (markers.length === 1) return new Promise(resolve => { finish = resolve; });
      if (markers.length === 2) h.setEpochs([[SELF, 1]]);
      return h.snapshot();
    };
    const stalled = h.tick(t + 35_000);
    h.clock.now = t + 40_000;
    h.controller.wake(true);
    await stalled;
    assert.deepEqual(markers, [undefined, 0]);
    // The interrupted request may have committed on the server, but its late response
    // cannot replace the new authoritative snapshot (the fork test checks CAS in this ordering).
    finish({ ...h.snapshot(), members: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.controller.view.phase, "live");
    await h.tick(t + 41_000);
    assert.deepEqual(markers, [undefined, 0, undefined]);
    return { markers: markers.map(m => m ?? null), lateSnapshotIgnored: true };
  },
  async ownSeatChanged() {
    const h = recoveryHarness();
    h.setEpochs([[SELF, 2]]);
    const t = await h.establishRelay();
    const markers: (number | undefined)[] = [];
    let n = 0;
    h.rpc.renew = async (_room, _join, marker) => {
      markers.push(marker);
      if (++n === 1) throw new MeetingRpcError("unavailable");
      if (n === 2) throw new MeetingRpcError("expired");
      return h.snapshot();
    };
    h.rpc.join = async (_code, next) => {
      h.setLocal(next);
      h.setEpochs([[PEER, 1]]);
      return h.snapshot();
    };
    await h.tick(t + 30_000);
    await h.tick(t + 40_000);
    assert.notEqual(h.controller.view.localJoin, SELF);
    assert.equal(h.posted.at(-1)!.input.attempt, 1);
    await h.tick(t + 41_000);
    assert.deepEqual(markers, [undefined, 2, undefined]);
    return { oldMarker: markers[1], nextMarker: markers[2] ?? null, replacementAttempt: h.posted.at(-1)!.input.attempt };
  },
};
