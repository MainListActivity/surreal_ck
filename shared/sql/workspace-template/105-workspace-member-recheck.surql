-- rollback-impact: reviewed 105 只新增内部提醒表与其字段；回退保留 DDL，旧版不访问该表。
-- Opaque invalidation only. Keep 104's activity/role gate on user and business rows.
-- An already-open participant may see only its own signal after revocation.
-- The browser must ask the Hono authority; this row never proves any permission.
DEFINE TABLE OVERWRITE workspace_member_recheck SCHEMAFULL
  PERMISSIONS
    FOR select WHERE session::ac() = 'participant' AND $auth != NONE
      AND $token.sub != NONE AND record::id(id) = $token.sub
      AND expires_at > time::now()
    FOR create, update, delete NONE;
DEFINE FIELD OVERWRITE revision ON TABLE workspace_member_recheck TYPE uuid;
DEFINE FIELD OVERWRITE expires_at ON TABLE workspace_member_recheck TYPE datetime
  PERMISSIONS FOR select NONE;
DEFINE INDEX IF NOT EXISTS workspace_member_recheck_expiry ON TABLE workspace_member_recheck FIELDS expires_at;

-- Ordinary database Owner sessions also bypass table DML permissions. Guard
-- that path, but do not treat a DDL owner who can remove this event as trusted.
DEFINE EVENT OVERWRITE workspace_member_recheck_control_plane ON TABLE workspace_member_recheck
  WHEN session::ac() != NONE
  THEN { THROW 'member-recheck-control-plane-only'; };
