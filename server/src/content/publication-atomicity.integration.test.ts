import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { createSyntheticLegislationBatch, type IngestionBatch, type PublishBatchRequest } from "@surreal-ck/shared/platform-content";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { provisionContentPublisher } from "./publisher-session";
import { PlatformContentService } from "./service";
import { SurrealPlatformContentStore } from "./store";

const localTest = test.skipIf(process.env.RUN_LOCAL_PLATFORM_CONTENT_TESTS !== "1");
const operator = { subject: "operator:publication-fixture", capabilities: ["content.submit", "content.publish", "content.read", "content.withdraw", "content.restore"] } as const;
const localUrl = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8999/rpc";
const serviceFor = (store: SurrealPlatformContentStore) => new PlatformContentService({ store, sources: [{ sourceKey: "fixture.synthetic.cn", label: "fixture", status: "active", allowedActions: ["submit", "publish", "withdraw", "restore"] }] });

async function withFixture(run: (root: Surreal, publisher: Surreal, second: Surreal) => Promise<void>) {
  const namespace = `publication_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
  const database = "platform";
  const root = new Surreal(), publisher = new Surreal(), second = new Surreal();
  try {
    await root.connect(localUrl, { authentication: { username: "root", password: "root" } });
    await root.query(`DEFINE NAMESPACE ${namespace};`);
    await root.use({ namespace });
    await root.query("DEFINE DATABASE platform;");
    await root.use({ namespace, database });
    for (const script of await loadPlatformContentScripts()) await root.query(script.sql);
    const pass = crypto.randomUUID();
    await provisionContentPublisher(root, pass);
    for (const client of [publisher, second]) {
      await client.connect(localUrl, { namespace, database });
      await client.signin({ namespace, database, access: "content_publisher", variables: { pass } });
    }
    await root.query(`CREATE content_source:fixture CONTENT { source_key: "fixture.synthetic.cn", label: "fixture", status: "active",
      allowed_actions: ["submit", "publish", "withdraw", "restore"], base_url: "https://example.invalid" };`);
    await run(root, publisher, second);
  } finally {
    await Promise.allSettled([publisher.close(), second.close()]);
    await root.close();
    // The caller owns the disposable memory/TiKV fixture, including its namespace lifecycle.
  }
}

async function submit(service: PlatformContentService, batch: IngestionBatch, operationKey: string, entryKeys = batch.items.map(item => item.entryKey)): Promise<PublishBatchRequest> {
  const result = await service.submitBatch(operator, batch);
  expect(result.entries.map(entry => entry.status)).toEqual(batch.items.map(() => "accepted"));
  return { batchId: result.batchId, validationRevision: 1, entryKeys, idempotencyKey: operationKey };
}

async function snapshot(root: Surreal, request: PublishBatchRequest) {
  const [requests, batches, receipts, events, audits] = await root.query<[
    Array<{ public_id: string; status: string; response?: unknown }>, Array<{ status: string }>,
    Array<{ entry_key: string; status: string; version_id?: string }>, Array<{ event_kind: string }>, Array<{ kind: string }>,
  ]>(`SELECT public_id, status, response FROM publication_request WHERE idempotency_key = $key;
      SELECT status FROM ingestion_batch WHERE public_id = $batch;
      SELECT entry_key, status, version.public_id AS version_id FROM publication_item_result WHERE request.idempotency_key = $key ORDER BY entry_key;
      SELECT event_kind FROM publication_event WHERE request.idempotency_key = $key;
      SELECT kind FROM platform_content_audit_event WHERE kind = "publication_completed" AND batch.public_id = $batch;`,
    { key: request.idempotencyKey, batch: request.batchId });
  expect(requests).toHaveLength(1);
  expect(batches).toHaveLength(1);
  return { request: requests[0]!, batch: batches[0]!, receipts, events, audits };
}

for (const stage of ["batch", "audit"] as const) {
  localTest(`发布完成状态一致性（${stage} 阶段）`, async () => {
    await withFixture(async (root, publisher) => {
      const firstStore = new SurrealPlatformContentStore(publisher);
      const service = serviceFor(firstStore);
      const batch = await createSyntheticLegislationBatch();
      const request = await submit(service, batch, `publication-final-${stage}`);
      if (stage === "batch") {
        await root.query(`DEFINE EVENT reject_fixture_batch ON TABLE ingestion_batch WHEN $event = "UPDATE" THEN { THROW "fixture batch rejection"; };`);
      } else {
        await root.query(`DEFINE EVENT reject_fixture_audit ON TABLE platform_content_audit_event
          WHEN $event = "CREATE" AND $after.kind = "publication_completed" THEN { THROW "fixture audit rejection"; };`);
      }
      await expect(service.publishBatch(operator, request)).rejects.toThrow(`fixture ${stage} rejection`);
      const failed = await snapshot(root, request);
      expect(failed.request.status).toBe("pending");
      expect(failed.request.response).toBeUndefined();
      expect(failed.batch.status).toBe("ready");
      expect(failed.receipts).toHaveLength(1);
      expect(failed.receipts[0]!.status).toBe("published");
      expect(failed.events).toHaveLength(1);
      expect(failed.audits).toHaveLength(0);
      expect(await firstStore.findPublicationByIdempotency({ actorSubject: operator.subject, idempotencyKey: request.idempotencyKey })).toBeNull();
      await root.query(stage === "batch" ? "REMOVE EVENT reject_fixture_batch ON TABLE ingestion_batch;" : "REMOVE EVENT reject_fixture_audit ON TABLE platform_content_audit_event;");
      const resumed = serviceFor(new SurrealPlatformContentStore(publisher));
      const result = await resumed.publishBatch(operator, request);
      expect(result.status).toBe("completed");
      expect(result.entries).toEqual([{ entryKey: request.entryKeys[0], status: "published", versionId: failed.receipts[0]!.version_id, issues: [] }]);
      expect(result.publicationId).toBe(failed.request.public_id);
      expect(await resumed.publishBatch(operator, request)).toEqual(result);
      const finished = await snapshot(root, request);
      expect(finished.request.response).toEqual(result);
      expect(finished.batch.status).toBe("published");
      expect(finished.receipts).toEqual(failed.receipts);
      expect(finished.events).toEqual(failed.events);
      expect(finished.audits).toHaveLength(1);
      expect(await root.query("SELECT VALUE count() FROM content_version GROUP ALL;")).toEqual([[1]]);
    });
  });
}

for (const action of ["withdraw", "restore"] as const) {
  localTest(`发布条目恢复（${action}）与部分结果一致性`, async () => {
    await withFixture(async (root, publisher, second) => {
      const service = serviceFor(new SurrealPlatformContentStore(publisher));
      const law = await createSyntheticLegislationBatch();
      const seed = await submit(service, law, "publication-seed");
      expect((await service.publishBatch(operator, seed)).status).toBe("completed");
      const [items] = await root.query<[Array<{ public_id: string; version_id: string; publication_revision: number }>]>(
        "SELECT public_id, current_version.public_id AS version_id, publication_revision FROM content_item;");
      const item = items[0]!;
      const stateEntry = (operation: "withdraw" | "restore", revision: number) => ({
        entryKey: `${operation}-entry`, operation, payload: {
          target: { itemId: item.public_id, expectedVersionId: item.version_id, expectedPublicationRevision: revision },
          reason: `synthetic ${operation}`, evidenceRefs: [],
        },
      });
      if (action === "restore") {
        const prep = await submit(service, { ...law, idempotencyKey: "withdraw-before-restore", items: [stateEntry("withdraw", 1)] }, "publication-prep");
        expect((await service.publishBatch(operator, prep)).status).toBe("completed");
      }
      const revision = action === "restore" ? 2 : 1;
      const secondPart = structuredClone(law.items[0]!);
      if (secondPart.operation !== "upsert") throw new Error("fixture expected upsert");
      secondPart.entryKey = "new-entry";
      secondPart.payload.source.recordKey = "new-synthetic-law";
      const batch = { ...law, idempotencyKey: `interrupted-${action}`, items: [stateEntry(action, revision), secondPart] };
      // The missing key is an explicitly blocked result, not a fabricated success.
      const request = await submit(service, batch, `publication-interrupted-${action}`, [`${action}-entry`, "new-entry", "missing-entry"]);
      class InterruptedStore extends SurrealPlatformContentStore {
        override async applyPublication(input: Parameters<SurrealPlatformContentStore["applyPublication"]>[0]) {
          const result = await super.applyPublication(input);
          if (input.entryKey === `${action}-entry`) throw new Error("fixture process interrupted after committed entry");
          return result;
        }
      }
      await expect(serviceFor(new InterruptedStore(publisher)).publishBatch(operator, request)).rejects.toThrow("fixture process interrupted");
      const incomplete = await snapshot(root, request);
      expect(incomplete.request.status).toBe("pending");
      expect(incomplete.receipts).toEqual([{ entry_key: `${action}-entry`, status: "published", version_id: item.version_id }]);
      expect(incomplete.events).toEqual([{ event_kind: action === "withdraw" ? "withdrawn" : "restored" }]);
      expect(incomplete.audits).toHaveLength(0);
      const resumed = serviceFor(new SurrealPlatformContentStore(second));
      const result = await resumed.publishBatch(operator, request);
      expect(result.status).toBe("partial");
      expect(result.entries.map(entry => entry.status)).toEqual(["published", "published", "blocked"]);
      expect(result.entries[0]!.versionId).toBe(item.version_id);
      expect(await resumed.publishBatch(operator, request)).toEqual(result);
      const finished = await snapshot(root, request);
      expect(finished.request.response).toEqual(result);
      expect(finished.receipts).toHaveLength(3);
      expect(finished.events).toHaveLength(2);
      expect(finished.audits).toHaveLength(1);
      const [target] = await root.query<[Array<{ publication_revision: number; publication_status: string }>]>(
        "SELECT publication_revision, publication_status FROM content_item WHERE public_id = $id;", { id: item.public_id });
      expect(target).toEqual([{ publication_revision: revision + 1, publication_status: action === "withdraw" ? "withdrawn" : "published" }]);
    });
  });
}

localTest("并发发布请求的收据一致性", async () => {
  await withFixture(async (root, publisher, second) => {
    const first = serviceFor(new SurrealPlatformContentStore(publisher));
    const batch = await createSyntheticLegislationBatch();
    const request = await submit(first, batch, "concurrent-publication");
    function barrier() {
      let arrived = 0;
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      return async () => {
        if (++arrived === 2) release();
        await ready;
      };
    }
    const entryBarrier = barrier(), finishBarrier = barrier();
    let conflicts = 0;
    const errors: string[] = [];
    const racingStore = (db: Surreal) => {
      let entryEntered = false, finishEntered = false;
      return new SurrealPlatformContentStore({ async query(sql, params) {
        if (!entryEntered && sql.includes("CREATE $version CONTENT")) {
          entryEntered = true; await entryBarrier();
        }
        if (!finishEntered && sql.includes("platform-content-reservation-state")) {
          finishEntered = true; await finishBarrier();
        }
        try { return await db.query(sql, params); }
        catch (error) {
          if (sql.startsWith("BEGIN TRANSACTION;")) {
            if (isAtomicConflict(error)) conflicts++;
            errors.push(String(error));
          }
          throw error;
        }
      } });
    };
    const outcomes = await Promise.all([serviceFor(racingStore(publisher)).publishBatch(operator, request), serviceFor(racingStore(second)).publishBatch(operator, request)]);
    expect(outcomes[0]!.status).toBe("completed");
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]!.entries[0]!.status).toBe("published");
    const finished = await snapshot(root, request);
    expect(finished.receipts).toHaveLength(1);
    expect(finished.events).toHaveLength(1);
    expect(finished.audits).toHaveLength(1);
    expect(await root.query("SELECT VALUE count() FROM content_version GROUP ALL;")).toEqual([[1]]);
    console.info("[publication-concurrency]", JSON.stringify({ conflicts, errors }));
    // The local production-equivalent TiKV verification must exercise at least one actual conflict.
    // Memory can serialize concurrent requests without a storage conflict; either outcome must preserve invariants.
    if (process.env.PUBLICATION_TIKV_CONFLICT_REQUIRED === "1") expect(conflicts).toBeGreaterThan(0);
  });
}, 30_000);

for (const stage of ["entry", "completion"] as const) {
  localTest(`发布确认与恢复（${stage} 阶段）`, async () => {
    await withFixture(async (root, publisher, second) => {
      const batch = await createSyntheticLegislationBatch();
      const service = serviceFor(new SurrealPlatformContentStore(publisher));
      const request = await submit(service, batch, `lost-${stage}`);
      let lost = false;
      let readbackLost = false;
      const interrupted = new SurrealPlatformContentStore({ async query(sql, params) {
        const write = stage === "entry" ? sql.includes("CREATE $version CONTENT") : sql.includes("platform-content-reservation-state");
        const readback = stage === "entry" ? sql.includes("SELECT status, version.public_id AS version_id") : sql.includes("SELECT response FROM publication_request");
        if (lost && !readbackLost && readback) {
          readbackLost = true;
          throw new Error("synthetic readback unavailable");
        }
        const result = await publisher.query(sql, params);
        if (!lost && write) {
          lost = true;
          throw new Error("synthetic commit response unavailable");
        }
        return result;
      } });
      await expect(serviceFor(interrupted).publishBatch(operator, request)).rejects.toThrow("synthetic readback unavailable");
      expect(lost && readbackLost).toBe(true);
      const existing = await snapshot(root, request);
      expect(existing.request.status).toBe(stage === "entry" ? "pending" : "completed");
      expect(existing.receipts).toHaveLength(1);
      expect(existing.events).toHaveLength(1);
      expect(existing.audits).toHaveLength(stage === "entry" ? 0 : 1);
      const resumed = await serviceFor(new SurrealPlatformContentStore(second)).publishBatch(operator, request);
      expect(resumed.status).toBe("completed");
      expect(resumed.entries[0]!.status).toBe("published");
      expect(resumed.entries[0]!.versionId).toBe(existing.receipts[0]!.version_id);
      const finished = await snapshot(root, request);
      expect(finished.request.response).toEqual(resumed);
      expect(finished.events).toHaveLength(1);
      expect(finished.receipts).toHaveLength(1);
      expect(finished.audits).toHaveLength(1);
      expect(await root.query("SELECT VALUE count() FROM content_version GROUP ALL;")).toEqual([[1]]);
    });
  });
}
