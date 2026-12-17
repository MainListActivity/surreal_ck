/** Workspace metadata only: never counted as a business sheet. */
export const WORKSPACE_MEMBER_RECHECK = "workspace_member_recheck";
export const MEMBER_RECHECK_CHECKPOINT = 105;

// Compatibility with old/minimal workspaces: do not query a missing table or
// implicitly create it on a membership change.
export const MEMBER_RECHECK_READY = `
  LET $recheckSchema = (INFO FOR DB).tables;
  LET $recheckCheckpoint = IF $recheckSchema.workspace_member_recheck != NONE AND $recheckSchema.schema_version != NONE {
    SELECT VALUE version FROM ONLY schema_version:current
  } ELSE { NONE };
  LET $recheckReady = $recheckCheckpoint != NONE AND $recheckCheckpoint >= ${MEMBER_RECHECK_CHECKPOINT};
`;

/** Embedded only inside an already authenticated root membership transaction, in the target DB. */
export const COLLECT_EXPIRED_MEMBER_RECHECKS = `
  LET $expiredHints = SELECT VALUE id FROM workspace_member_recheck
    WHERE expires_at <= time::now() LIMIT 16;
  FOR $hint IN $expiredHints { DELETE $hint RETURN NONE; };
`;

/** Contained in the transaction's version-guarded branch; no detached best-effort writes. */
export const WRITE_MEMBER_RECHECK = `
  UPSERT type::record('workspace_member_recheck', $targetSubject)
    SET revision = <uuid>$revision, expires_at = time::now() + 2h RETURN NONE;
`;
