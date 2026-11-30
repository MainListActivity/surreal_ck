-- 一位债权人仍对应一条申报；分笔明细和固定利息为可选字段。
DEFINE FIELD IF NOT EXISTS claim_items ON TABLE claim_submission TYPE option<array<object>> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS fixed_interest ON TABLE claim_submission TYPE option<number>
  ASSERT $value = NONE OR $value >= 0;

DEFINE FIELD OVERWRITE attachment_type ON TABLE claim_attachment TYPE string
  ASSERT $value INSIDE ["contract", "statement", "judgment", "invoice", "other"];

-- 兼容旧名册的 person 与导入推断出的 individual。
DEFINE FIELD OVERWRITE subject_type ON TABLE creditor_roster TYPE string
  ASSERT $value INSIDE ["enterprise", "person", "individual"];
