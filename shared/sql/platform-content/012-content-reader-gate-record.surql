-- Reader projection writes gate IDs as [workspace, version record string].
-- Point-read that record during row and field permission checks, then explicitly
-- validate every bound field and the actor. An absent/malformed gate never opens.
-- This only replaces the two functions; it does not rewrite gates or rebuild indexes.
BEGIN TRANSACTION;
DEFINE FUNCTION OVERWRITE fn::content_reader_visible($version: record<content_version>) {
 IF !fn::content_reader_active() { RETURN false; };
 LET $p = SELECT * FROM ONLY $auth;
 LET $gate = type::record("content_read_gate", [$p.workspace_id, <string>$version]);
 LET $g = SELECT * FROM ONLY $gate;
 IF $g = NONE OR $g.workspace_id != $p.workspace_id OR $g.version != $version OR $g.revision != $p.revision
  OR $g.status != "active" OR $token.sub NOT IN $g.allowed_subjects OR $g.collection_matched != true OR $g.source_status != "active" OR $g.publication_status != "published"
  OR $g.license_from > time::now() OR ($g.license_until != NONE AND $g.license_until <= time::now()) { RETURN false; };
 RETURN array::len(array::intersect($g.actions, $g.license_actions)) > 0 OR array::len(array::intersect($g.ai_actions, $g.license_actions)) > 0;
};

DEFINE FUNCTION OVERWRITE fn::content_reader_action($version: record<content_version>, $action: string) {
 IF !fn::content_reader_active() { RETURN false; };
 LET $p = SELECT * FROM ONLY $auth;
 LET $gate = type::record("content_read_gate", [$p.workspace_id, <string>$version]);
 LET $g = SELECT * FROM ONLY $gate;
 IF $g = NONE OR $g.workspace_id != $p.workspace_id OR $g.version != $version OR $g.revision != $p.revision
  OR $g.status != "active" OR $token.sub NOT IN $g.allowed_subjects OR $g.collection_matched != true OR $g.source_status != "active" OR $g.publication_status != "published"
  OR $g.license_from > time::now() OR ($g.license_until != NONE AND $g.license_until <= time::now()) { RETURN false; };
 IF $action = "metadata" { RETURN ("browse" IN $g.actions AND "browse" IN $g.license_actions) OR ("search" IN $g.actions AND "search" IN $g.license_actions); };
 IF $action = "ai_use" { RETURN ("research" IN $g.ai_actions AND "research" IN $g.license_actions) OR ("generate" IN $g.ai_actions AND "generate" IN $g.license_actions); };
 RETURN $action IN $g.actions AND $action IN $g.license_actions;
};
COMMIT TRANSACTION;
