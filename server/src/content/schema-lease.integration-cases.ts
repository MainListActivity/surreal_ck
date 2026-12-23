import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { loadPlatformContentScripts, PLATFORM_CONTENT_SCHEMA_VERSION } from "@surreal-ck/shared/platform-content-schema";
import { withStartupMigrationLease } from "../db/startup-migration-lease";
import { ensurePlatformContentSchema, type PlatformContentSchemaClient } from "./schema";

const database = "platform_content";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(endpoint: string, run: (namespace: string, connect: (database: string) => Promise<Surreal>) => Promise<void>) {
  const address = new URL(endpoint);
  if (address.hostname !== "127.0.0.1") throw new Error("the fixture requires an isolated TiKV endpoint on loopback");
  const namespace = "platform_lease_" + crypto.randomUUID().replaceAll("-", "");
  const sessions: Surreal[] = [];
  try {
    const connect = async (db?: string) => {
      const client = new Surreal();
      sessions.push(client);
      await client.connect(address.href.replace(/^http/u, "ws").replace(/\/$/u, "") + "/rpc");
      await client.signin({ username: "root", password: "root" });
      if (db) await client.use({ namespace, database: db });
      return client;
    };
    const setup = await connect();
    await setup.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace};
      DEFINE DATABASE _system; DEFINE DATABASE ${database}; USE DB _system;
      DEFINE TABLE IF NOT EXISTS _system_startup_lease;`);
    await run(namespace, connect);
  } finally {
    await Promise.all(sessions.map(client => client.close()));
  }
}

async function readCheckpoint(db: Surreal) {
  const [rows] = await db.query<[Array<{ version: number; applied_at: unknown }>]>(
    "SELECT version, applied_at FROM platform_content_schema_version:current;",
  );
  return rows?.[0];
}

function pauseBeforeCheckpoint(db: Surreal, reached: ReturnType<typeof deferred>, release: ReturnType<typeof deferred>): PlatformContentSchemaClient {
  return {
    use: scope => db.use(scope),
    async query(sql, params) {
      if (sql.includes("UPSERT platform_content_schema_version:current")) {
        reached.resolve();
        await release.promise;
      }
      return await db.query(sql, params);
    },
  };
}

/** Register in the already-pinned TiKV startup lease suite, not the ordinary unit shards. */
export function registerPlatformContentSchemaLeaseTests(run: boolean, endpoint: string): void {
  const integration = test.skipIf(!run);
  for (const advance of [true, false]) {
    integration(advance ? "real TiKV: a reclaimed origin cannot regress a checkpoint after its successor advances"
      : "real TiKV: a reclaimed origin fails before writing even when the successor has not advanced", async () => {
      await fixture(endpoint, async (namespace, connect) => {
        const [slowLease, fastLease, slowContent, fastContent] = await Promise.all([
          connect("_system"), connect("_system"), connect(database), connect(database),
        ]);
        const scripts = (await loadPlatformContentScripts()).slice(0, 3);
        await ensurePlatformContentSchema(fastContent, { namespace, database, loadScripts: async () => scripts.slice(0, 1) });
        const before = await readCheckpoint(fastContent);
        expect(before?.version).toBe(1);
        const reached = deferred();
        const release = deferred();
        let appliedByStale: number[] = [];
        const stale = withStartupMigrationLease(slowLease, async ({ owner }) => {
          const options = { namespace, database, leaseOwner: owner, loadScripts: async () => scripts.slice(0, 2) };
          appliedByStale = (await ensurePlatformContentSchema(pauseBeforeCheckpoint(slowContent, reached, release), options)).appliedVersions;
        }, async () => { throw new Error("stale origin unexpectedly became a readiness reader"); }).then(
          () => ({ ok: true as const }),
          (cause: unknown) => ({ ok: false as const, error: String(cause) }),
        );

        try {
          await Promise.race([reached.promise, stale.then(value => {
            throw new Error("old origin ended before reaching checkpoint: " + JSON.stringify(value));
          })]);
          await fastLease.query("DELETE _system_startup_lease:current;");
          await withStartupMigrationLease(fastLease, async ({ owner }) => {
            if (advance) {
              const options = { namespace, database, leaseOwner: owner, loadScripts: async () => scripts };
              expect((await ensurePlatformContentSchema(fastContent, options)).appliedVersions).toEqual([2, 3]);
            }
            const committed = await readCheckpoint(fastContent);
            expect(committed?.version).toBe(advance ? 3 : 1);
            release.resolve();
            const resumed = await stale;
            const [leaseRows] = await fastLease.query<[Array<{ owner: string }>]>("SELECT owner FROM _system_startup_lease:current;");
            expect({
              resumed,
              appliedByStale,
              checkpoint: await readCheckpoint(fastContent),
              ownerAfterStale: leaseRows?.[0]?.owner,
            }).toMatchObject({
              resumed: { ok: false, error: expect.stringContaining("Startup migration lease was lost") },
              appliedByStale: [],
              checkpoint: committed,
              ownerAfterStale: owner,
            });
          }, async () => { throw new Error("successor failed to acquire the reclaimed lease"); });
        } finally {
          release.resolve();
          await stale;
        }
      });
    }, 120_000);
  }

  integration("real TiKV: platform migration startup, rerun, readiness and zero migrations preserve the checkpoint", async () => {
    await fixture(endpoint, async (namespace, connect) => {
      const lease = await connect("_system");
      const content = await connect(database);
      const noScripts = { namespace, database, loadScripts: async () => [] };
      await withStartupMigrationLease(lease, async ({ owner }) => {
        expect(await ensurePlatformContentSchema(content, { ...noScripts, leaseOwner: owner }))
          .toEqual({ fromVersion: 0, toVersion: 0, appliedVersions: [] });
        const baseline = { namespace, database, leaseOwner: owner };
        const result = await ensurePlatformContentSchema(content, baseline);
        expect(result).toEqual({
          fromVersion: 0, toVersion: PLATFORM_CONTENT_SCHEMA_VERSION,
          appliedVersions: Array.from({ length: PLATFORM_CONTENT_SCHEMA_VERSION }, (_, i) => i + 1),
        });
        const committed = await readCheckpoint(content);
        expect(committed?.version).toBe(PLATFORM_CONTENT_SCHEMA_VERSION);
        const noChanges = { fromVersion: PLATFORM_CONTENT_SCHEMA_VERSION, toVersion: PLATFORM_CONTENT_SCHEMA_VERSION, appliedVersions: [] };
        expect(await ensurePlatformContentSchema(content, baseline)).toEqual(noChanges);
        expect(await ensurePlatformContentSchema(content, { ...baseline, readinessOnly: true })).toEqual(noChanges);
        expect(await ensurePlatformContentSchema(content, { ...noScripts, leaseOwner: owner })).toEqual(noChanges);
        expect(await readCheckpoint(content)).toEqual(committed);
      }, async () => { throw new Error("normal origin did not acquire the lease"); });
    });
  }, 120_000);
}
