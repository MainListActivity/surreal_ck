import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParticipantInfo, ParticipantPermission, Room } from "livekit-server-sdk";
import { decodeJwt } from "jose";
import { PrivateMeetingSfu, type SfuActor } from "./sfu";
import { SfuStateStore } from "./sfu-persistence";

// Function-level, authorized synthetic fixture. It does not start a real meeting,
// connect to a network address or transmit media. The conditional unresponsive
// call is an injected model of the observed ordering, not a LiveKit diagnosis.
const config = { privateUrl: "http://127.0.0.1:18780", signalUrl: "http://127.0.0.1:18783",
  key: randomBytes(24).toString("hex"), secret: randomBytes(32).toString("hex"), maxSeats: 4 };

function probe() {
  const rooms: string[] = [];
  const events: string[] = [];
  let identity = "";
  let closed = false;
  let failUpdate = false;
  let failRemove = false;
  let rejectAfterClose = true;
  let failPause = false;
  let failClose = false;
  let incompleteReceipt = false;
  let beforeUpdate: (() => Promise<void>) | undefined;
  let removes = 0;
  let updates = 0;
  let closes = 0;
  const check = (target: string) => { expect(target).toBe(identity); };
  const admin = {
    createRoom: async ({ name }: { name: string }) => { rooms.push(name); return new Room({ name }); },
    listRooms: async () => rooms.map((name) => new Room({ name })),
    deleteRoom: async () => {},
    updateParticipant: async (_room: string, target: string) => {
      check(target); updates++; events.push("update");
      await beforeUpdate?.();
      if (failUpdate || (rejectAfterClose && closed)) throw new Error("simulated-timeout");
      return new ParticipantInfo({ identity: target, permission: new ParticipantPermission({ canPublish: incompleteReceipt }) });
    },
    removeParticipant: async (_room: string, target: string) => {
      check(target); removes++; events.push("remove");
      if (failRemove) throw new Error("simulated-removal-unavailable");
    },
  };
  return { admin, events, setIdentity: (value: string) => { identity = value; },
    setFailure: (update: boolean, removal: boolean) => { failUpdate = update; failRemove = removal; },
    setConditional: (value: boolean) => { rejectAfterClose = value; },
    setSignalFailure: (pause: boolean, close: boolean) => { failPause = pause; failClose = close; },
    setIncompleteReceipt: () => { incompleteReceipt = true; },
    onUpdate: (callback: () => Promise<void>) => { beforeUpdate = callback; },
    pause: () => { events.push("pause"); if (failPause) throw new Error("synthetic-pause-failure"); },
    close: () => { closed = true; closes++; events.push("close"); if (failClose) throw new Error("synthetic-close-failure"); },
    counts: () => ({ removals: removes, updates, closes }),
  };
}

async function setup(p: ReturnType<typeof probe>, store?: SfuStateStore) {
  const service = new PrivateMeetingSfu(config, p.admin, Date.now, undefined, undefined, undefined, store);
  await service.whenReady();
  const host: SfuActor = { workspace: "workspace1", subject: "host", name: "host", expiresAt: Date.now() + 60_000 };
  const guest: SfuActor = { ...host, subject: "speaker", name: "speaker" };
  const room = await service.create(host, 3);
  const invitation = await service.invite(host, room.id, guest.subject, "speaker");
  p.setIdentity(invitation.id);
  const grant = await service.credentials(guest, room.id);
  // Credentials legitimately replace the invitation's placeholder display name.
  const member = { ...invitation, name: guest.name };
  expect(await service.participants(host, room.id)).toContainEqual(member);
  const lease = await service.authorizeSignal(grant.token);
  if (!lease || lease === "unavailable") throw new Error("synthetic-lease-not-established");
  let detach: (() => void) | undefined;
  detach = service.attachSignal(lease, () => { detach?.(); p.close(); }, p.pause);
  expect(detach).toBeFunction();
  return { service, host, guest, room, member, grant, lease };
}

// Original close -> update -> remove-on-error order, isolated reference replay.
// This is the previous source's operation order evaluated against the same
// controlled adapter; it is intentionally not treated as a real upstream failure.
async function legacyOrder(p: ReturnType<typeof probe>, room: string, identity: string): Promise<number> {
  p.close();
  try { await p.admin.updateParticipant(room, identity); return 204; }
  catch { await p.admin.removeParticipant(room, identity).catch(() => undefined); return 503; }
}

test("20 paired order-sensitive timeouts: close-first reference versus real pause-update-close implementation", async () => {
  let legacyFailures = 0;
  let revisedFailures = 0;
  for (let trial = 1; trial <= 20; trial++) {
    const old = probe(); old.setIdentity("reference");
    if (await legacyOrder(old, "synthetic", "reference") !== 204) legacyFailures++;
    expect(old.events).toEqual(["close", "update", "remove"]);
    const dir = await mkdtemp(join(tmpdir(), "sfu-stop-order-"));
    const store = new SfuStateStore(dir);
    const next = probe();
    const h = await setup(next, store);
    try {
      next.onUpdate(async () => {
        const loaded = await store.load();
        expect(loaded.kind).toBe("ok");
        if (loaded.kind !== "ok") throw new Error("synthetic-durable-witness-missing");
        expect(loaded.snapshot.rooms[0]!.participants!.find((p) => p.id === h.member.id))
          .toMatchObject({ role: "listener", publicationStop: "pending", leaseUntil: 0 });
        expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
        expect(h.service.attachSignal(h.lease, () => {})).toBeUndefined();
      });
      try { await h.service.stopPublishing(h.host, h.room.id, h.member.id); }
      catch { revisedFailures++; }
      expect(next.events).toEqual(["pause", "update", "close"]);
      expect(next.counts()).toEqual({ updates: 1, removals: 0, closes: 1 });
      expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "confirmed" });
      const renewed = await h.service.credentials(h.guest, h.room.id);
      expect(decodeJwt(renewed.token).video).toMatchObject({ canPublish: false });
      const listener = await h.service.authorizeSignal(renewed.token);
      if (!listener || listener === "unavailable") throw new Error("synthetic-listener-not-established");
      let listenerClosed = 0;
      expect(h.service.attachSignal(listener, () => { listenerClosed++; }, () => {})).toBeFunction();
      await h.service.stopPublishing(h.host, h.room.id, h.member.id);
      expect(listenerClosed).toBe(0);
      expect(next.counts()).toEqual({ updates: 1, removals: 0, closes: 1 });
    } finally { h.service.close(); await rm(dir, { recursive: true, force: true }); }
  }
  console.info("[publication-stop-order-fixture]", JSON.stringify({ trials: 20, legacyFailures, revisedFailures, scope: "conditional synthetic fault; no actual audio" }));
  expect(legacyFailures).toBe(20);
  expect(revisedFailures).toBe(0);
});

test("independent upstream timeout remains 503 even after actual adapter removal confirmation; retry does not disturb listener", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-timeout-"));
  const store = new SfuStateStore(dir);
  const p = probe(); p.setConditional(false); p.setFailure(true, false);
  const h = await setup(p, store);
  try {
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({
      status: 503, code: "meeting-sfu-publication-stop-confirmed", message: "已停止对方发言。",
    });
    expect(p.events).toEqual(["pause", "update", "remove", "close"]);
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
    const grant = await h.service.credentials(h.guest, h.room.id);
    expect(decodeJwt(grant.token).video).toMatchObject({ canPublish: false });
    const listener = await h.service.authorizeSignal(grant.token);
    if (!listener || listener === "unavailable") throw new Error("synthetic-listener-not-established");
    let listenerClosed = 0;
    h.service.attachSignal(listener, () => { listenerClosed++; });
    await h.service.stopPublishing(h.host, h.room.id, h.member.id);
    expect(listenerClosed).toBe(0);
    expect(p.counts()).toEqual({ updates: 1, removals: 1, closes: 1 });
  } finally { h.service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("signal callback failures and incomplete upper permission receipt never masquerade as control success", async () => {
  for (const scenario of ["pause", "close", "receipt"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "sfu-stop-incomplete-"));
    const p = probe();
    p.setSignalFailure(scenario === "pause", scenario === "close");
    if (scenario === "receipt") p.setIncompleteReceipt();
    const h = await setup(p, new SfuStateStore(dir));
    try {
      await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({
        status: 503, code: "meeting-sfu-publication-stop-confirmed",
      });
      expect(p.events).toEqual(scenario === "pause" ? ["pause", "remove", "close"]
        : scenario === "receipt" ? ["pause", "update", "remove", "close"] : ["pause", "update", "close"]);
      expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
      const before = p.counts();
      await h.service.stopPublishing(h.host, h.room.id, h.member.id);
      expect(p.counts()).toEqual(before);
    } finally { h.service.close(); await rm(dir, { recursive: true, force: true }); }
  }
});

test("dual-control failure is explicitly unconfirmed, durable across recovery, and same-identity retry confirms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-recover-"));
  const store = new SfuStateStore(dir);
  const p = probe(); p.setConditional(false); p.setFailure(true, true);
  const h = await setup(p, store);
  let recovered: PrivateMeetingSfu | undefined;
  try {
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({ status: 503,
      code: "meeting-sfu-publication-stop-unconfirmed", message: "已禁止对方再次发言，但暂时无法确认声音已停止，请重试；如仍能听到，可将对方移出会议。" });
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
    await expect(h.service.credentials(h.guest, h.room.id)).rejects.toMatchObject({ status: 403 });
    const loaded = await store.load();
    expect(loaded.kind === "ok" && loaded.snapshot.rooms[0]!.participants!.find((p) => p.id === h.member.id))
      .toMatchObject({ role: "listener", publicationStop: "pending", leaseUntil: 0 });
    h.service.close();
    recovered = new PrivateMeetingSfu(config, p.admin, Date.now, undefined, undefined, undefined, store);
    await recovered.whenReady();
    // Real serial maintenance may run before any read reconstitutes the lazy
    // member map. It cannot erase the already durable publication stop.
    const worker = recovered as unknown as { serial(operation: () => Promise<void>): Promise<void>; sweep(): Promise<void> };
    await worker.serial(() => worker.sweep());
    const afterMaintenance = await store.load();
    expect(afterMaintenance.kind).toBe("ok");
    if (afterMaintenance.kind !== "ok") throw new Error("synthetic-durable-witness-missing");
    expect(afterMaintenance.snapshot.rooms[0]!.participants).toHaveLength(2);
    expect(afterMaintenance.snapshot.rooms[0]!.participants!.find((p) => p.id === h.member.id))
      .toMatchObject({ role: "listener", publicationStop: "pending", leaseUntil: 0 });
    // Host read reconstructs the same persisted member; old publishing grants and
    // fresh credentials continue to be refused while the upstream result is unknown.
    await expect(recovered.participants(h.host, h.room.id)).rejects.toMatchObject({ status: 503 });
    expect(await recovered.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "pending" });
    expect(await recovered.authorizeSignal(h.grant.token)).toBeUndefined();
    await expect(recovered.credentials(h.guest, h.room.id)).rejects.toMatchObject({ status: 403 });
    await expect(recovered.stopPublishing(h.guest, h.room.id, h.member.id)).rejects.toMatchObject({ status: 403 });
    p.setFailure(false, false);
    await recovered.stopPublishing(h.host, h.room.id, h.member.id);
    expect(p.counts()).toEqual({ updates: 1, removals: 2, closes: 1 });
    await recovered.stopPublishing(h.host, h.room.id, h.member.id);
    expect(p.counts()).toEqual({ updates: 1, removals: 2, closes: 1 });
    const grant = await recovered.credentials(h.guest, h.room.id);
    expect(decodeJwt(grant.token).video).toMatchObject({ canPublish: false });
  } finally { h.service.close(); recovered?.close(); await rm(dir, { recursive: true, force: true }); }
});

test("existing maintenance sweep confirms a previously pending stop without authorizing a new publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-sweep-"));
  const p = probe(); p.setConditional(false); p.setFailure(true, true);
  const h = await setup(p, new SfuStateStore(dir));
  try {
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({ status: 503 });
    expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "pending" });
    p.setFailure(false, false);
    // Drive one existing maintenance step deterministically; no timer or new schedule.
    await (h.service as unknown as { sweep(): Promise<void> }).sweep();
    expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "confirmed" });
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
    await h.service.stopPublishing(h.host, h.room.id, h.member.id);
    expect(p.counts().updates).toBe(1);
    expect(p.counts().removals).toBe(2);
  } finally { h.service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("readonly bridge with stale pending snapshot never removes a listener confirmed by the durable writer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-readonly-"));
  const p = probe(); p.setConditional(false); p.setFailure(true, true);
  const h = await setup(p, new SfuStateStore(dir));
  let bridge: PrivateMeetingSfu | undefined;
  try {
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({ status: 503 });
    bridge = new PrivateMeetingSfu(config, p.admin, Date.now, undefined, undefined, undefined, new SfuStateStore(dir, true));
    await bridge.whenReady();
    await expect(bridge.participants(h.host, h.room.id)).rejects.toMatchObject({ status: 503 });
    expect(await bridge.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "pending" });
    p.setFailure(false, false);
    await h.service.stopPublishing(h.host, h.room.id, h.member.id);
    const grant = await h.service.credentials(h.guest, h.room.id);
    const listener = await h.service.authorizeSignal(grant.token);
    if (!listener || listener === "unavailable") throw new Error("synthetic-listener-not-established");
    let listenerClosed = 0;
    expect(h.service.attachSignal(listener, () => { listenerClosed++; })).toBeFunction();
    expect(await bridge.authorizeSignal(h.grant.token)).toBeUndefined();
    const before = p.counts();
    // The existing old bridge maintenance tick must leave the confirmed same
    // identity alone, even though its local recovered snapshot remains pending.
    await (bridge as unknown as { sweep(): Promise<void> }).sweep();
    expect(p.counts()).toEqual(before);
    expect(listenerClosed).toBe(0);
    expect(await h.service.authorizeSignal(grant.token)).toEqual(listener);
    expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "confirmed" });
  } finally { h.service.close(); bridge?.close(); await rm(dir, { recursive: true, force: true }); }
});

test("durability failure is generic 503, refuses publication and never claims accepted stop; a later same-identity action can recover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-write-"));
  let failWrite = false;
  const store = new SfuStateStore(dir, false, { writeFile: async (...args) => {
    if (failWrite) throw new Error("simulated-write-failure");
    return writeFile(...args);
  } });
  const p = probe(); const h = await setup(p, store);
  try {
    failWrite = true;
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({ status: 503, code: "meeting-sfu-unavailable" });
    expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "unpersisted" });
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
    await expect(h.service.credentials(h.guest, h.room.id)).rejects.toMatchObject({ status: 403 });
    expect(p.events).toEqual(["pause", "remove", "close"]);
    failWrite = false;
    await h.service.stopPublishing(h.host, h.room.id, h.member.id);
    expect(await h.service.participants(h.host, h.room.id)).toContainEqual({ ...h.member, role: "listener", publicationStop: "confirmed" });
    expect(p.counts()).toEqual({ updates: 0, removals: 1, closes: 1 });
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
  } finally { h.service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("without a writable store no durable stop is claimed", async () => {
  const p = probe(); const h = await setup(p);
  try {
    await expect(h.service.stopPublishing(h.host, h.room.id, h.member.id)).rejects.toMatchObject({ status: 503, code: "meeting-sfu-unavailable" });
    expect(await h.service.authorizeSignal(h.grant.token)).toBeUndefined();
    await expect(h.service.credentials(h.guest, h.room.id)).rejects.toMatchObject({ status: 403 });
    expect(p.events).toEqual(["pause", "remove", "close"]);
  } finally { h.service.close(); }
});

// The ordinary endpoint cannot assert durable authorization for a V2 room:
// its existing controller/release authority remains a separate DB-backed path.
test("ordinary publication control does not claim V2 bridged revocation; existing V2 release still works", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sfu-stop-bridged-"));
  const p = probe();
  const daily = async () => ({ append: async () => {}, close: async () => {}, canStop: async () => true, stop: async () => {}, resume: () => {} });
  const admin = { ...p.admin, listParticipants: async () => [], updateRoomMetadata: async () => new Room() };
  const service = new PrivateMeetingSfu(config, admin, Date.now, async () => {}, daily, undefined, new SfuStateStore(dir));
  try {
    const controller: SfuActor = { workspace: "workspace1", subject: "fixture-internal-controller", name: "controller", expiresAt: Date.now() + 60_000 };
    const guest = { ...controller, subject: "speaker" };
    const room = await service.createPromoted(controller, 3);
    const member = await service.invite(controller, room.id, guest.subject, "speaker");
    p.setIdentity(member.id);
    await expect(service.stopPublishing(guest, room.id, member.id)).rejects.toMatchObject({ status: 403 });
    await expect(service.stopPublishing(controller, room.id, member.id)).rejects.toMatchObject({ status: 503, code: "meeting-sfu-unavailable" });
    expect(await service.participants(controller, room.id)).toContainEqual(member);
    expect(p.counts()).toEqual({ updates: 0, removals: 0, closes: 0 });
    await service.releasePromoted(controller, room.id, member.id);
    expect(await service.participants(controller, room.id)).not.toContainEqual(member);
    expect(p.counts()).toEqual({ updates: 0, removals: 1, closes: 0 });
  } finally { service.close(); await rm(dir, { recursive: true, force: true }); }
});
