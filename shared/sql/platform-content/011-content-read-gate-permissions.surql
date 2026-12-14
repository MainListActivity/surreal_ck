DEFINE TABLE OVERWRITE content_read_gate SCHEMAFULL
 PERMISSIONS
  FOR select WHERE $access = "content_reader"
   AND workspace_id = $token.workspace_id
   AND revision = $token.entitlement_revision
   AND $token.sub IN allowed_subjects
   AND status = "active"
   AND fn::content_reader_active()
  FOR create, update WHERE $auth = content_projection_identity:server
  FOR delete NONE;
