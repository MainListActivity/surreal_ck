-- 增加独立运营能力，授权仍由现有运营主体机制管理。
DEFINE FIELD OVERWRITE capability ON TABLE platform_operator_capability TYPE string
  ASSERT $value INSIDE [
    "quota.read", "subscription.manage", "override.manage", "reconcile.audit", "drift.manage", "ledger.rebuild",
    "content.read", "content.submit", "content.publish", "content.withdraw", "content.restore", "content.source.manage",
    "entitlement.gift", "entitlement.repair",
    "activation.summary.read", "activation.followup.read", "activation.followup.write",
    "activation.proposal.read", "activation.proposal.submit", "activation.proposal.review", "activation.proposal.execute", "activation.proposal.takeover",
    "activation.autonomy.read", "activation.autonomy.manage",
    "rollout.manage",
    "funnel.read",
    "internal-ai.endpoint-probe",
    "test.manage",
    "test.provision",
    "privacy.manage",
    "retention.manage",
    "billing.paddle.claim",
  ];

DEFINE FIELD IF NOT EXISTS response_summary_ref ON TABLE privacy_request TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$');

DEFINE INDEX IF NOT EXISTS billing_subscription_claim_queue ON TABLE billing_subscription
  COLUMNS environment, quota_state, subscription_id;

-- 审计引用在工作区拆除后仍可用于对账，表中只保存结构化元数据。
DEFINE TABLE IF NOT EXISTS ops_legal_billing_audit SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS action ON TABLE ops_legal_billing_audit TYPE
  "privacy.registered" | "privacy.responded" | "hosted.registered" | "hosted.cleared"
  | "hosted.hold_set" | "hosted.hold_released" | "paddle.claimed";
DEFINE FIELD IF NOT EXISTS target ON TABLE ops_legal_billing_audit TYPE record<privacy_request | workspace | billing_subscription>;
DEFINE FIELD IF NOT EXISTS actor_subject ON TABLE ops_legal_billing_audit TYPE string;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE ops_legal_billing_audit TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS effective_at ON TABLE ops_legal_billing_audit TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE ops_legal_billing_audit TYPE option<record<workspace>>;
DEFINE FIELD IF NOT EXISTS billing_account ON TABLE ops_legal_billing_audit TYPE option<record<billing_account>>;
DEFINE FIELD IF NOT EXISTS result ON TABLE ops_legal_billing_audit TYPE option<"claimed" | "blocked_by_assignment" | "review_required">;
DEFINE INDEX IF NOT EXISTS ops_legal_billing_audit_target ON TABLE ops_legal_billing_audit COLUMNS target, occurred_at;
DEFINE EVENT IF NOT EXISTS ops_legal_billing_audit_immutable ON TABLE ops_legal_billing_audit
  WHEN $event INSIDE ["UPDATE", "DELETE"]
  THEN { THROW "immutable-control-plane-record:ops_legal_billing_audit"; };
