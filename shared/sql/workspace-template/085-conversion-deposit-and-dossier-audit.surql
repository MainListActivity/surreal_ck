DEFINE FIELD IF NOT EXISTS supplement_fee_standard ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=500
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];

-- 079 已定义数组；显式声明元素，确保升级前后的嵌套快照都能写入。
DEFINE FIELD IF NOT EXISTS procedure_conversions.* ON TABLE bankruptcy_case TYPE object FLEXIBLE;
ALTER FIELD procedure_conversions.* ON TABLE bankruptcy_case FLEXIBLE;

DEFINE EVENT IF NOT EXISTS bankruptcy_case_conversion_history ON TABLE bankruptcy_case
  WHEN $event = 'UPDATE' AND $before.procedure_conversions != $after.procedure_conversions THEN {
    LET $history = $before.procedure_conversions ?? [];
    IF array::slice($after.procedure_conversions ?? [], 0, array::len($history)) != $history {
      THROW 'bankruptcy case: conversion history is append only';
    };
  };

DEFINE FIELD IF NOT EXISTS deposit_disposition ON TABLE reorg_investor TYPE string DEFAULT 'held'
  ASSERT $value INSIDE ['held', 'applied_to_investment', 'forfeited_to_estate', 'refunded']
  MIGRATE EXISTING ROWS AS deposit_disposition_085 USING 'held';
DEFINE FIELD IF NOT EXISTS deposit_disposition_amount ON TABLE reorg_investor TYPE number DEFAULT 0 ASSERT $value >= 0
  MIGRATE EXISTING ROWS AS deposit_disposition_amount_085 USING 0;
DEFINE FIELD IF NOT EXISTS deposit_disposition_note ON TABLE reorg_investor TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 1000;
DEFINE FIELD IF NOT EXISTS linked_estate_asset_id ON TABLE reorg_investor TYPE option<record<estate_asset>>;
