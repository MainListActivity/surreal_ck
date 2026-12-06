-- D33：商用修订与测试/试用报价独立发布。
BEGIN TRANSACTION;
IF !record::exists(product_plan_revision:hosted_business_v1) {
CREATE content_template_revision:hosted_v1 CONTENT { collections: [], actions: [], created_by_subject: "system:migration:065" };
CREATE ai_template_revision:hosted_v1 CONTENT { actions: ["research", "generate"], created_by_subject: "system:migration:065" };
CREATE feature_template_revision:hosted_team_v1 CONTENT {
  features: [
    { feature_key: "ai_cycle_allowance", enabled: true, limit_value: 200 },
    { feature_key: "meeting_transcription_hours", enabled: true, limit_value: 5 }
  ],
  created_by_subject: "system:migration:065"
};
CREATE product_plan:hosted_team SET plan_key = "hosted_team", display_name = "Hosted Team", status = "active";
CREATE product_plan_revision:hosted_team_v1 CONTENT {
  plan: product_plan:hosted_team, revision: 1, resource_template: quota_plan_revision:max_v4,
  content_template: content_template_revision:hosted_v1, ai_template: ai_template_revision:hosted_v1,
  feature_template: feature_template_revision:hosted_team_v1, created_by_subject: "system:migration:065", correlation_id: "migration:065"
};
UPDATE product_plan:hosted_team SET active_revision = product_plan_revision:hosted_team_v1;
CREATE feature_template_revision:hosted_business_v1 CONTENT {
  features: [
    { feature_key: "ai_cycle_allowance", enabled: true, limit_value: 600 },
    { feature_key: "meeting_transcription_hours", enabled: true, limit_value: 15 },
    { feature_key: "external_collaborator_portal", enabled: true },
    { feature_key: "roster_verified_meeting_voting", enabled: true },
    { feature_key: "meeting_evidence_records", enabled: true }
  ],
  created_by_subject: "system:migration:065"
};
CREATE product_plan:hosted_business SET plan_key = "hosted_business", display_name = "Hosted Business", status = "active";
CREATE product_plan_revision:hosted_business_v1 CONTENT {
  plan: product_plan:hosted_business, revision: 1, resource_template: quota_plan_revision:max_v4,
  content_template: content_template_revision:hosted_v1, ai_template: ai_template_revision:hosted_v1,
  feature_template: feature_template_revision:hosted_business_v1, created_by_subject: "system:migration:065", correlation_id: "migration:065"
};
UPDATE product_plan:hosted_business SET active_revision = product_plan_revision:hosted_business_v1;
};
COMMIT TRANSACTION;

DEFINE FIELD IF NOT EXISTS workspace_hosted_ai_cycle_until ON TABLE workspace TYPE option<datetime>;

DEFINE TABLE IF NOT EXISTS hosted_transcription_usage SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS samples ON TABLE hosted_transcription_usage TYPE int ASSERT $value >= 0;
