// Runs in a separate Bun process, without the application rejection handler.
import assert from "node:assert/strict";
import { createRootConnectionManager } from "../../src/db/root-connection";
const manager = createRootConnectionManager({ label: "query-contract" });
await manager.init();
try {
  const session = await manager.getDatabaseSession("_system", "main");
  const mode = process.argv[2];
  const statement = 'THROW "fixture-denied";';
  let caught = 0; let failuresSeen = 0;
  try {
    if (mode === "single") await session.query(statement);
    else if (mode === "transaction") await session.query("BEGIN; RETURN 1; " + statement + " COMMIT;");
    else if (mode === "collect") await session.query(statement).collect();
    else if (mode === "retry") await session.query(statement).retry({ attempts: 1, retryDelay: 1, retryable: () => { failuresSeen++; return true; } }).collect();
    else if (mode === "closed") {
      await session.closeSession();
      await session.query("RETURN 1;");
    } else if (mode === "early") {
      const pending = session.query(statement).json();
      assert.equal(typeof pending.then, "function");
    } else assert.fail("unknown scenario");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.match(error.message, mode === "closed" ? /session/i : /fixture-denied/);
    caught++;
  }
  assert.equal(caught, mode === "early" ? 0 : 1);
  const current = await manager.getDatabaseSession("_system", "main");
  if (mode === "closed") assert.notEqual(current, session);
  assert.deepEqual(await current.query("RETURN 1;").collect(), [1]);
  if (mode === "retry") {
    // One initial failure and one bounded retry.
    assert.equal(failuresSeen, 2);
    await current.query("CREATE query_observation SET n = 1;").retry({ attempts: 2 }).collect();
    const [rows] = await current.query("SELECT n FROM query_observation;").collect();
    assert.deepEqual(rows, [{ n: 1 }]);
  }
  await Bun.sleep(50);
  console.log("complete");
} finally {
  await manager.close();
}
