import { describe, expect, test } from "bun:test";
import { QueryError } from "surrealdb";
import {
  annotateMigrationError,
  runMigrationSqlWithConflictRetry,
  splitMigrationRetryUnits,
} from "./migration-sql-retry";

const retryable = () => new QueryError({
  kind: "Query",
  message: "Cannot COMMIT: Transaction conflict: fixture-table. This transaction can be retried",
});

describe("splitMigrationRetryUnits", () => {
  test("keeps a BEGIN..COMMIT block as one unit and splits surrounding DDL", () => {
    const units = splitMigrationRetryUnits(`
BEGIN TRANSACTION;
CREATE item:one SET n = 1;
COMMIT TRANSACTION;
DEFINE TABLE IF NOT EXISTS later SCHEMAFULL PERMISSIONS NONE;
`);
    expect(units).toHaveLength(2);
    expect(units[0]).toContain("BEGIN TRANSACTION");
    expect(units[0]).toContain("CREATE item:one");
    expect(units[0]).toContain("COMMIT TRANSACTION");
    expect(units[1]).toContain("DEFINE TABLE IF NOT EXISTS later");
  });

  test("does not split on semicolons inside line comments", async () => {
    const sql = await Bun.file(new URL("../../../shared/sql/system/004-quota-commercial-authority.surql", import.meta.url)).text();
    const units = splitMigrationRetryUnits(sql);
    expect(units[0]).toContain("DEFINE TABLE IF NOT EXISTS billing_account");
    expect(units.some((unit) => /^\s*every table\b/i.test(unit))).toBeFalse();
  });

  test("counts migration 101 index define as statement 12", async () => {
    const sql = await Bun.file(new URL("../../../shared/sql/system/101-paddle-event-queue-lanes.surql", import.meta.url)).text();
    const units = splitMigrationRetryUnits(sql);
    expect(units[11]).toContain("DEFINE INDEX IF NOT EXISTS billing_event_state_order_subscription");
  });
});

describe("runMigrationSqlWithConflictRetry", () => {
  test("reproduces: a retryable conflict fails immediately when retries are disabled", async () => {
    const error = retryable();
    let attempts = 0;
    const db = {
      async query() {
        attempts += 1;
        throw error;
      },
    };
    await expect(runMigrationSqlWithConflictRetry(db, "DEFINE TABLE IF NOT EXISTS t SCHEMAFULL;", 101, 1))
      .rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(error).toMatchObject({ migrationVersion: 101, statementIndex: 1 });
    expect(error.message).toContain("migration v101 statement 1:");
  });

  test("retries a definite conflict then succeeds", async () => {
    const calls: string[] = [];
    let attempts = 0;
    const db = {
      async query(sql: string) {
        calls.push(sql);
        if (sql.includes("billing_event_state_order_subscription") && ++attempts === 1) throw retryable();
        return [[]];
      },
    };
    await runMigrationSqlWithConflictRetry(db, `
DEFINE TABLE IF NOT EXISTS paddle_event_lane SCHEMAFULL PERMISSIONS NONE;
DEFINE INDEX IF NOT EXISTS billing_event_state_order_subscription ON TABLE billing_event_state FIELDS order_subscription;
`, 101);
    expect(attempts).toBe(2);
    expect(calls.filter((sql) => sql.includes("billing_event_state_order_subscription"))).toHaveLength(2);
    expect(calls.filter((sql) => sql.includes("DEFINE TABLE IF NOT EXISTS paddle_event_lane"))).toHaveLength(1);
  });

  test("non-retryable errors fail immediately without consuming the attempt budget", async () => {
    const error = new Error("connection lost; write result unknown");
    let attempts = 0;
    const db = {
      async query() {
        attempts += 1;
        throw error;
      },
    };
    await expect(runMigrationSqlWithConflictRetry(db, "DEFINE TABLE IF NOT EXISTS t SCHEMAFULL;", 7, 8))
      .rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(error).toMatchObject({ migrationVersion: 7, statementIndex: 1 });
  });

  test("exhausted retries throw the original error with migration version and statement index", async () => {
    const error = retryable();
    let attempts = 0;
    const db = {
      async query() {
        attempts += 1;
        throw error;
      },
    };
    await expect(runMigrationSqlWithConflictRetry(db, "DEFINE INDEX IF NOT EXISTS x ON TABLE t FIELDS a;", 101, 4))
      .rejects.toBe(error);
    expect(attempts).toBe(4);
    expect(error).toMatchObject({ migrationVersion: 101, statementIndex: 1 });
    expect(error.message.startsWith("migration v101 statement 1:")).toBeTrue();
  });

  test("transactional migrations retry as one unit and only commit once", async () => {
    let attempts = 0;
    let creates = 0;
    const db = {
      async query(sql: string) {
        if (!sql.includes("BEGIN TRANSACTION")) return [[]];
        attempts += 1;
        if (attempts === 1) throw retryable();
        creates += 1;
        return [[]];
      },
    };
    await runMigrationSqlWithConflictRetry(db, `
BEGIN TRANSACTION;
CREATE item:one SET n = 1;
COMMIT TRANSACTION;
`, 98);
    expect(attempts).toBe(2);
    expect(creates).toBe(1);
  });
});

describe("annotateMigrationError", () => {
  test("annotates checkpoint failures as statement 0 without losing the original error", () => {
    const error = retryable();
    expect(() => annotateMigrationError(error, 42, 0)).toThrow(error);
    expect(error).toMatchObject({ migrationVersion: 42, statementIndex: 0 });
  });
});
