DEFINE FIELD OVERWRITE action ON TABLE product_entitlement_audit TYPE string
  ASSERT $value INSIDE ["publish", "assign", "grant", "revoke", "repair", "content_revoke"];
