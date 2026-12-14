import { expect, test } from "bun:test";
import { AlreadyExistsError } from "surrealdb";
import { withStartupMigrationLease } from "./startup-migration-lease";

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
