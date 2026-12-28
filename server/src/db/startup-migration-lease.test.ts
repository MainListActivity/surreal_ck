import { expect, test } from "bun:test";
import { AlreadyExistsError } from "surrealdb";
import { withStartupMigrationLease, withWorkspaceRetryLease } from "./startup-migration-lease";

test("concurrent origins have one migration executor and one readiness-only contender", async () => {
  let owner: unknown;
  const steps: string[] = [];
  let releaseWorker!: () => void;
  const pending = new Promise<void>((resolve) => { releaseWorker = resolve; });
  const db = {
    async query(sql: string, bindings?: Record<string, unknown>) {
      if (sql.startsWith("CREATE")) {
        if (owner) throw new AlreadyExistsError("lease held");
        owner = bindings?.owner;
      } else if (sql.startsWith("DELETE")) {
        expect(bindings?.owner).toBe(owner);
        owner = undefined;
      } else if (sql.startsWith("SELECT")) {
        return [owner ? [{ owner }] : []];
      } else {
        throw new Error("unexpected lease statement");
      }
    },
  };
  const migrate = async () => {
    steps.push("migrate");
    await pending;
  };
  const assertReady = async () => { steps.push("readiness"); };
  const first = withStartupMigrationLease(db, migrate, assertReady);
  const second = withStartupMigrationLease(db, migrate, assertReady, {
    wait: async () => { releaseWorker(); await first; },
  });
  await Promise.all([first, second]);
  expect(steps).toEqual(["migrate", "readiness"]);
  expect(owner).toBeUndefined();
});

function fakeLease() {
  const state: { owner?: unknown } = {};
  return { state, db: { async query(sql: string, bindings?: Record<string, unknown>) {
    if (sql.startsWith("CREATE")) {
      if (state.owner) throw new AlreadyExistsError("lease held");
      state.owner = bindings?.owner;
    } else if (sql.startsWith("DELETE")) {
      if (state.owner === bindings?.owner) state.owner = undefined;
    }
    return [state.owner ? [{ owner: state.owner }] : []];
  } } };
}

test("后台重试占用租约时，启动等它结束后自己迁移，不能只做就绪检查", async () => {
  const { db, state } = fakeLease();
  const steps: string[] = [];
  let finish!: () => void;
  const retry = withWorkspaceRetryLease(db, () => new Promise<void>((resolve) => { finish = resolve; }));
  await Bun.sleep(0);
  await withStartupMigrationLease(db, async () => { steps.push("migrate"); }, async () => { steps.push("readiness"); },
    { wait: async () => { finish(); await retry; } });
  expect(await retry).toBeTrue();
  expect(steps).toEqual(["migrate"]);
  expect(state.owner).toBeUndefined();
});

test("后台重试进程崩溃留下的租约到期后由启动接管；启动迁移留下的仍要求人工核对", async () => {
  for (const [owner, outcome] of [["workspace-retry:dead", "migrate"], ["dead-startup", "refused"]] as const) {
    const { db, state } = fakeLease();
    state.owner = owner;
    let at = 0;
    const steps: string[] = [];
    await withStartupMigrationLease(db, async () => { steps.push("migrate"); }, async () => { steps.push("readiness"); },
      { now: () => at, wait: async (ms) => { at += ms * 100; } }).catch(() => steps.push("refused"));
    expect(steps).toEqual([outcome]);
  }
});

test("启动迁移进行中，后台重试跳过这一轮", async () => {
  const { db } = fakeLease();
  let ran = false;
  await withStartupMigrationLease(db, async () => {
    expect(await withWorkspaceRetryLease(db, async () => { ran = true; })).toBeFalse();
  }, async () => undefined);
  expect(ran).toBeFalse();
});

test("ordinary startup contender reaches the same 120-second lease deadline without clearing its holder", async () => {
  const { db, state } = fakeLease();
  state.owner = "startup-holder";
  let at = 0;
  let called = false;
  await expect(withStartupMigrationLease(db, async () => { called = true; }, async () => { called = true; }, {
    now: () => at, wait: async (ms) => { at += ms; },
  })).rejects.toThrow("Startup migration lease is still held; check the executor before clearing it");
  expect(at).toBe(120_000);
  expect(called).toBeFalse();
  expect(state.owner).toBe("startup-holder");
});
