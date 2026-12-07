-- D37：正式试用容量切换至 trial_v3（8 表 / 14 字段 / 100 记录），替换 QA fixture lca10_qa_r1；已开通试用不迁移。
BEGIN TRANSACTION;
IF !record::exists(product_plan:pro_trial) {
  CREATE product_plan:pro_trial SET
    plan_key = "pro_trial",
    display_name = "Pro Trial",
    status = "active";
};
IF record::exists(product_plan_revision:hg7zr9pzw9he03forv09) AND !record::exists(product_plan_revision:pro_trial_v1) {
  LET $source_product = (SELECT * FROM ONLY product_plan_revision:hg7zr9pzw9he03forv09);
  CREATE product_plan_revision:pro_trial_v1 CONTENT {
    plan: product_plan:pro_trial,
    revision: 1,
    resource_template: quota_plan_revision:trial_v3,
    content_template: $source_product.content_template,
    ai_template: $source_product.ai_template,
    feature_template: $source_product.feature_template,
    created_by_subject: "system:migration:068",
    correlation_id: "migration:068"
  };
  UPDATE product_plan:pro_trial SET active_revision = product_plan_revision:pro_trial_v1;
};
IF record::exists(product_plan_revision:pro_trial_v1) AND record::exists(pro_trial_revision:lca10_qa_r1) AND !record::exists(pro_trial_revision:pro_trial_r2) {
  LET $source_trial = (SELECT * FROM ONLY pro_trial_revision:lca10_qa_r1);
  CREATE pro_trial_revision:pro_trial_r2 CONTENT {
    product_revision: product_plan_revision:pro_trial_v1,
    research_rate: $source_trial.research_rate,
    rate_revision: $source_trial.rate_revision,
    duration_days: 7,
    reminder_hours: $source_trial.reminder_hours,
    fixture: false,
    approved_by: "产品负责人(Claude) D37",
    approval_reason: "D37: 正式试用容量切换至 trial_v3（8 表 / 14 字段 / 100 记录），替换 QA fixture lca10_qa_r1"
  };
  IF record::exists(pro_trial_configuration:current) {
    UPDATE pro_trial_configuration:current SET
      revision = pro_trial_revision:pro_trial_r2,
      updated_by = "system:migration:068";
  };
};
COMMIT TRANSACTION;
