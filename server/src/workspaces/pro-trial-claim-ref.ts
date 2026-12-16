// The SDK quotes a hash starting with a digit in provisioning_operation, while SQL
// <string>record may not. Validate the exact claim shape before casting; other
// workspace operation IDs (and missing or malformed values) are not trial claims.
export function boundTrialClaimSql(operation: "provisioning_operation" | "$target.provisioning_operation"
  | "$liveCandidate.provisioning_operation" | "$workspace.provisioning_operation") {
  return `IF string::matches(${operation} ?? "", "^pro_trial_claim:([a-f][0-9a-f]{63}|⟨[0-9][0-9a-f]{63}⟩)$")
    { <record>${operation} } ELSE { NONE }`;
}
