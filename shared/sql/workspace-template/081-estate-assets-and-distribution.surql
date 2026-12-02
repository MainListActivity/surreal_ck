DEFINE TABLE IF NOT EXISTS estate_asset SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update, delete WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  });
DEFINE FIELD IF NOT EXISTS asset_name ON TABLE estate_asset TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS category ON TABLE estate_asset TYPE string
  ASSERT $value INSIDE ['real_estate', 'equipment', 'receivable', 'cash', 'equity', 'other'];
DEFINE FIELD IF NOT EXISTS appraisal_value ON TABLE estate_asset TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS realized_net_value ON TABLE estate_asset TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS status ON TABLE estate_asset TYPE string DEFAULT 'taken_over'
  ASSERT $value INSIDE ['taken_over', 'appraised', 'auctioning', 'realized', 'uncollectible'];
DEFINE FIELD IF NOT EXISTS collateral_tag ON TABLE estate_asset TYPE option<string>;
-- 新台账仅存名册关联，匹配旧申报识别码在调用者内存中完成。
DEFINE FIELD IF NOT EXISTS secured_creditor_code ON TABLE estate_asset TYPE option<string>
  ASSERT $value = NONE OR string::starts_with($value, 'creditor_roster:');
DEFINE FIELD IF NOT EXISTS note ON TABLE estate_asset TYPE option<string>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE estate_asset TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE estate_asset TYPE datetime VALUE time::now();

DEFINE TABLE IF NOT EXISTS estate_expense SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update, delete WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  });
DEFINE FIELD IF NOT EXISTS kind ON TABLE estate_expense TYPE string
  ASSERT $value INSIDE ['bankruptcy_cost', 'common_interest_debt', 'administrator_fee'];
DEFINE FIELD IF NOT EXISTS title ON TABLE estate_expense TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS amount ON TABLE estate_expense TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS paid ON TABLE estate_expense TYPE bool DEFAULT false;
DEFINE FIELD IF NOT EXISTS note ON TABLE estate_expense TYPE option<string>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE estate_expense TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE estate_expense TYPE datetime VALUE time::now();

-- 执行批次保留裁定认可时的分配快照，后续仅追加回单状态和凭据。
DEFINE TABLE IF NOT EXISTS distribution_batch_item SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS batch_name ON TABLE distribution_batch_item TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=160;
DEFINE FIELD IF NOT EXISTS ruling_id ON TABLE distribution_batch_item TYPE record<court_ruling> READONLY;
DEFINE FIELD IF NOT EXISTS line_no ON TABLE distribution_batch_item TYPE int READONLY ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS creditor_name ON TABLE distribution_batch_item TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS roster_id ON TABLE distribution_batch_item TYPE option<record<creditor_roster>> READONLY;
DEFINE FIELD IF NOT EXISTS submission_ids ON TABLE distribution_batch_item TYPE option<array<record<claim_submission>>> READONLY;
DEFINE FIELD IF NOT EXISTS identity_hint ON TABLE distribution_batch_item TYPE string READONLY
  ASSERT string::matches($value, '^尾号 (—|[a-zA-Z0-9*]{1,4})$');
DEFINE FIELD IF NOT EXISTS priority_tier ON TABLE distribution_batch_item TYPE string READONLY
  ASSERT $value INSIDE ['担保优先', '第一顺位·职工', '第二顺位·税款', '第三顺位·普通', '劣后不予分配'];
DEFINE FIELD IF NOT EXISTS confirmed_amount ON TABLE distribution_batch_item TYPE number READONLY ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS allocated_amount ON TABLE distribution_batch_item TYPE number READONLY
  ASSERT $value >= 0 AND $value <= $this.confirmed_amount;
DEFINE FIELD IF NOT EXISTS disposition ON TABLE distribution_batch_item TYPE string READONLY
  ASSERT $value INSIDE ['payable', 'escrow_litigation', 'escrow_unclaimed', 'subordinated_zero'];
DEFINE FIELD IF NOT EXISTS payout_status ON TABLE distribution_batch_item TYPE string DEFAULT 'pending'
  ASSERT $value INSIDE ['pending', 'paid', 'escrowed', 'released'];
DEFINE FIELD IF NOT EXISTS receipt_no ON TABLE distribution_batch_item TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS escrow_receipt_no ON TABLE distribution_batch_item TYPE option<string>;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE distribution_batch_item TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS distribution_batch_by_name ON TABLE distribution_batch_item COLUMNS batch_name, line_no UNIQUE;
DEFINE INDEX IF NOT EXISTS distribution_batch_by_ruling ON TABLE distribution_batch_item COLUMNS ruling_id, line_no UNIQUE;

DEFINE EVENT OVERWRITE distribution_batch_registration ON TABLE distribution_batch_item WHEN $event = 'CREATE' THEN {
  IF ($after.ruling_id.ruling_type ?? '') != 'distribution_approval'
    OR (bankruptcy_case:current.procedure_type ?? 'liquidation') != 'liquidation' OR $after.payout_status != 'pending'
    OR $after.receipt_no != NONE OR $after.escrow_receipt_no != NONE {
    THROW 'distribution batch: valid approval and pending execution required';
  };
  IF $after.disposition = 'payable' AND ($after.roster_id = NONE
    OR (SELECT VALUE id FROM ONLY creditor_payout_account WHERE roster_id = $after.roster_id LIMIT 1) = NONE
    OR array::any($after.submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])) {
    THROW 'distribution batch: payout unavailable';
  };
};

DEFINE EVENT OVERWRITE distribution_batch_receipt ON TABLE distribution_batch_item WHEN $event = 'UPDATE' THEN {
  LET $valid = ($before.payout_status = 'pending' AND $before.disposition = 'payable' AND $after.payout_status = 'paid')
    OR ($before.payout_status = 'pending' AND $before.disposition INSIDE ['escrow_litigation', 'escrow_unclaimed']
      AND $after.payout_status = 'escrowed')
    OR ($before.payout_status = 'escrowed' AND $after.payout_status = 'released');
  IF !$valid OR $after.allocated_amount <= 0 OR $after.receipt_no = NONE
    OR ($after.payout_status = 'escrowed' AND $after.escrow_receipt_no != $after.receipt_no)
    OR ($after.payout_status != 'escrowed' AND $after.escrow_receipt_no != $before.escrow_receipt_no)
    OR ($after.payout_status INSIDE ['paid', 'released']
      AND array::any($before.submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])) {
    THROW 'distribution batch: invalid receipt transition';
  };
};

DEFINE FIELD OVERWRITE ruling_type ON TABLE court_ruling TYPE string
  ASSERT $value INSIDE ['acceptance', 'claims_confirmation', 'reorg_approval', 'reorg_cramdown',
    'reorg_to_liquidation', 'conciliation_approval', 'conciliation_to_liquidation', 'distribution_approval', 'closure'];
