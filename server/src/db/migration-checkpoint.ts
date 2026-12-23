type CheckpointClient = {
  query(sql: string, bindings?: Record<string, unknown>): Promise<unknown>;
};

type CheckpointOptions = {
  target: "_system" | "platform_content";
  database: string;
  version: number;
  leaseOwner?: string;
  readCurrentVersion: () => Promise<number>;
};

/** Atomically fence the checkpoint against both lease replacement and version regression. */
export async function writeMigrationCheckpoint(db: CheckpointClient, options: CheckpointOptions): Promise<void> {
  const system = options.target === "_system";
  const record = system ? "_system_schema_version:current" : "platform_content_schema_version:current";
  const label = system ? "System schema" : "Platform content schema";
  const { database, version, leaseOwner } = options;
  if (system ? database !== "_system" : !/^[a-z][a-z0-9_]*$/u.test(database)) {
    throw new Error("Invalid migration checkpoint database");
  }
  if (!Number.isSafeInteger(version) || version <= 0) throw new Error("Invalid migration checkpoint version");

  // FOR UPDATE fences the exact lease key at commit on TiKV. A normal snapshot
  // read alone wouldn't notice a lease replacement between the read and commit.
  // USE changes the current scope without leaving this transaction/namespace.
  const leaseGuard = leaseOwner === undefined ? "" : `
    ${system ? "" : "USE DB _system;"}
    LET $lease = SELECT * FROM ONLY _system_startup_lease:current FOR UPDATE;
    ${system ? "" : `USE DB ${database};`}
    IF $lease = NONE OR $lease.owner != $lease_owner {
      THROW "${label} checkpoint was refused for version ${version}: Startup migration lease was lost";
    };
  `;

  await db.query(`
    BEGIN TRANSACTION;${leaseGuard}
      LET $current = (SELECT VALUE version FROM ${record} LIMIT 1)[0] ?? 0;
      IF $current < $version {
        UPSERT ${record} CONTENT { version: $version, applied_at: time::now() };
      };
    COMMIT TRANSACTION;
  `, leaseOwner === undefined ? { version } : { version, lease_owner: leaseOwner });

  // Keep the existing startup progress assertion. Authorization and monotonicity
  // are both decided inside the transaction; this read only confirms progress.
  if (leaseOwner !== undefined) {
    const stored = await options.readCurrentVersion();
    if (stored !== version) throw new Error(`${label} checkpoint was refused for version ${version} (stored ${stored})`);
  }
}
