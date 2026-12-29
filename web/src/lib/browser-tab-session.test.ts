import { describe, expect, test } from "bun:test";
import { createBrowserTabSession, tabSessionKeys } from "./browser-tab-session";

function storage(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); }, snapshot: () => Object.fromEntries(values) };
}
const mockSession = () => storage({ "oidc.access_token": "fixture", "oidc.exp": "123", "workspace.books.v1": "fixture-books" });
function tab(shared: ReturnType<typeof storage>, local: ReturnType<typeof storage>, revision = "revision-fixture") {
  return createBrowserTabSession({ shared: () => shared, tab: () => local, revision: () => revision });
}

describe("browser-local session lifecycle", () => {
  test("explicit retirement is scoped to shared browser storage, durable on reload and never includes identity", () => {
    const shared = storage(), old = mockSession(), elsewhere = mockSession();
    const sender = tab(shared, storage()), receiver = tab(shared, old), otherDevice = tab(storage(), elsewhere);
    let notices = 0;
    receiver.subscribe(() => notices++);
    expect(receiver.check()).toBe(false);
    sender.endHere();
    expect(Object.values(shared.snapshot())).toEqual(["retired:revision-fixture"]);
    // No storage callback was delivered: resume/reload must still check before using the session.
    expect(receiver.check()).toBe(true);
    expect(receiver.check()).toBe(true);
    expect(notices).toBe(1);
    for (const key of tabSessionKeys) expect(old.getItem(key)).toBeNull();
    expect(tab(shared, old).check()).toBe(true);
    expect(otherDevice.check()).toBe(false);
    expect(elsewhere.getItem("oidc.access_token")).toBe("fixture");
    expect(Object.values(shared.snapshot())).toEqual(["retired:revision-fixture"]);
  });
  test("transport retirement runs before ordinary cleanup while every preservation hook still runs once", () => {
    const shared = storage(), local = mockSession();
    const receiver = tab(shared, local);
    const order: string[] = [];
    receiver.subscribe(() => { order.push("preserve"); });
    receiver.subscribe(() => { order.push("view"); });
    receiver.subscribe(() => {
      order.push("transport");
      expect(local.getItem("oidc.access_token")).toBeNull();
    }, { beforeCleanup: true });
    tab(shared, storage()).endHere();
    expect(receiver.check()).toBe(true);
    expect(receiver.check()).toBe(true);
    expect(order).toEqual(["transport", "preserve", "view"]);
  });
  test("normal sign-in, reload and ordinary session updates do not advance the revision", () => {
    const shared = storage(), local = storage(), manager = tab(shared, local);
    expect(manager.beginLogin()).toBe(true);
    const captured = manager.captureCallback()!;
    expect(manager.commitLogin(captured)).toBe(true);
    local.setItem("oidc.access_token", "fixture-one");
    expect(manager.finishLogin(captured)).toBe(true);
    expect(manager.check()).toBe(false);
    local.setItem("oidc.access_token", "fixture-two");
    expect(tab(shared, local).check()).toBe(false);
    expect(shared.snapshot()).toEqual({});
  });
  test("only the latest deliberate sign-in completes a shared account change", () => {
    const shared = storage(), firstLocal = storage(), secondLocal = storage(), newLocal = storage();
    const first = tab(shared, firstLocal, "first-fixture");
    const second = tab(shared, secondLocal, "second-fixture");
    const third = tab(shared, newLocal, "third-fixture");
    first.endHere();
    expect(third.requiresExplicitLogin()).toBe(true);
    expect(third.beginLogin()).toBe(false);
    expect(first.beginLogin(true)).toBe(true);
    const firstRevision = first.captureCallback()!;
    expect(second.beginLogin(true)).toBe(true);
    const secondRevision = second.captureCallback()!;
    expect(secondRevision).not.toBe(firstRevision);
    expect(first.callbackCurrent(firstRevision)).toBe(false);
    expect(first.finishLogin(firstRevision)).toBe(false);
    expect(third.requiresExplicitLogin()).toBe(true);
    expect(second.commitLogin(secondRevision)).toBe(true);
    secondLocal.setItem("oidc.access_token", "fixture");
    expect(second.finishLogin(secondRevision)).toBe(true);
    expect(third.requiresExplicitLogin()).toBe(false);
    expect(first.locallyEnded()).toBe(true);
    expect(first.requiresExplicitLogin()).toBe(true);
    expect(third.beginLogin()).toBe(true);
    expect(second.check()).toBe(false);
  });
  test("late callbacks cannot replace a subsequent explicitly signed-in session", () => {
    const shared = storage(), local = storage(), manager = tab(shared, local);
    expect(manager.beginLogin()).toBe(true);
    const old = manager.captureCallback()!;
    tab(shared, storage()).endHere();
    expect(manager.check()).toBe(true);
    expect(manager.beginLogin()).toBe(false);
    expect(manager.beginLogin(true)).toBe(true);
    const fresh = manager.captureCallback()!;
    expect(fresh).not.toBe(old);
    expect(manager.callbackCurrent(old)).toBe(false);
    expect(manager.commitLogin(fresh)).toBe(true);
    local.setItem("oidc.access_token", "new-fixture");
    expect(manager.finishLogin(fresh)).toBe(true);
    expect(manager.callbackCurrent(old)).toBe(false);
    expect(manager.check()).toBe(false);
    expect(local.getItem("oidc.access_token")).toBe("new-fixture");
  });
});

test("local draft revision is read only, stable through ordinary refresh/renewal, and absent after a normal session ending", () => {
  const shared = storage(), local = mockSession();
  const manager = tab(shared, local);
  expect(manager.draftRevision()).toBe("initial");
  const before = shared.snapshot();
  // Normal refreshed document and silent token renewal do not advance revision.
  expect(tab(shared, local).draftRevision()).toBe("initial");
  local.setItem("oidc.access_token", "renewed-fixture");
  expect(manager.draftRevision()).toBe("initial");
  expect(shared.snapshot()).toEqual(before);
  manager.endHere();
  expect(manager.draftRevision()).toBeNull();
  expect(manager.beginLogin(true)).toBe(true);
  const next = manager.captureCallback()!;
  expect(next).not.toBe("initial");
  expect(manager.commitLogin(next)).toBe(true);
  local.setItem("oidc.access_token", "new-session-fixture");
  expect(manager.finishLogin(next)).toBe(true);
  expect(manager.draftRevision()).toBe(next);
});
