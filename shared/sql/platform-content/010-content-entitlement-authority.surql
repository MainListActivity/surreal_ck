DEFINE TABLE content_entitlement_authority SCHEMAFULL PERMISSIONS
  FOR select WHERE $auth = content_projection_identity:server
  FOR update WHERE $auth = content_projection_identity:server
  FOR create, delete NONE;
DEFINE FIELD generation ON content_entitlement_authority TYPE uuid
  PERMISSIONS FOR update NONE;
DEFINE FIELD revision ON content_entitlement_authority TYPE option<int>
  PERMISSIONS FOR update NONE;
DEFINE FIELD digest ON content_entitlement_authority TYPE option<string>
  PERMISSIONS FOR update NONE;
DEFINE FIELD write_nonce ON content_entitlement_authority TYPE uuid;
