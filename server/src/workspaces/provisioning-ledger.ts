import { SurrealNativeQuotaClient, type NativeQuotaQueryClient } from "../db/native-quota/client";

// The fork commits the maintenance fence before scanning. A failed scan can
// therefore prevent even REMOVE DATABASE. Never retry an ambiguous commit.
export async function compensateWithLedgerRecovery(
  db: NativeQuotaQueryClient,
  name: string,
  verify: () => Promise<unknown>,
  compensate: () => Promise<unknown>,
): Promise<void> {
  try {
    await compensate();
    return;
  } catch (cause) {
    if (!(cause instanceof Error && cause.message.includes("Database quota usage is not writable while its ledger is rebuilding"))) throw cause;
  }
  // REBUILD is a standalone operation in drain mode. Check the original
  // physical binding first, then repeat ALL guards inside the delete transaction.
  await verify();
  const started = performance.now();
  const result = await new SurrealNativeQuotaClient(db).rebuild(name);
  if (result.after.ledger_state !== "ready") throw new Error("provisioning-ledger-not-ready");
  await compensate();
  console.info("[provisioning] interrupted quota rebuild recovered and compensated", {
    dbName: name, changed: result.changed, elapsedMs: Math.round(performance.now() - started),
  });
}
