import { expect, mock, test } from "bun:test";
import { DateTime, QueryError, RecordId, type SurrealSession } from "surrealdb";
import { backfillPaddleBillingCountries } from "./paddle-billing-country";

for (const mode of ["country", "reschedule", "exhausted", "unknown"] as const) {
  test(`billing country: limit write conflicts without repeating address lookup (${mode})`, async () => {
    const task = {
      id: new RecordId("billing_event", "fixture"), event_id: "fixture", transaction_id: "txn_fixture",
      occurred_at: new DateTime(), customer_id: "ctm_fixture", address_id: "add_fixture",
    };
    const fetcher = mock(async () => mode === "reschedule" ? new Response(null, { status: 503 }) :
      Response.json({ data: { id: task.address_id, customer_id: task.customer_id, country_code: "DE", updated_at: "2025-01-01T00:00:00Z" } }));
    let writes = 0;
    const db = {
      query(sql: string) {
        return { signal: () => ({ collect: async () => {
          if (sql.includes("FROM billing_event")) return [[task]];
          writes++;
          if (mode === "unknown") throw new Error("connection lost");
          if (mode === "exhausted" || writes === 1) throw new QueryError({
            code: -32000, message: "Cannot COMMIT: Transaction conflict: Resource busy. This transaction can be retried",
          });
          return [];
        } }) };
      },
    } as unknown as Pick<SurrealSession, "query">;
    const work = backfillPaddleBillingCountries({ environment: "sandbox", apiKey: "fixture" },
      AbortSignal.timeout(5000), { fetcher, getDb: async () => db });
    if (mode === "unknown") await expect(work).rejects.toThrow("connection lost");
    else if (mode === "exhausted") await expect(work).rejects.toThrow("Transaction conflict");
    else expect(await work).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(writes).toBe(mode === "exhausted" ? 3 : mode === "unknown" ? 1 : 2);
  });
}
