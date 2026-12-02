REMOVE INDEX IF EXISTS distribution_batch_by_ruling ON TABLE distribution_batch_item;

DEFINE TABLE OVERWRITE distribution_batch_item SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS is_disputed_reserve ON TABLE distribution_batch_item TYPE option<bool> READONLY
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS parent_batch_name ON TABLE distribution_batch_item TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=160
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS original_item_id ON TABLE distribution_batch_item TYPE option<record<distribution_batch_item>> READONLY
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS judgment_note ON TABLE distribution_batch_item TYPE option<string>
  ASSERT $value = NONE OR (string::len($value) <= 2000 AND string::len(string::trim($value)) > 0)
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD OVERWRITE payout_status ON TABLE distribution_batch_item TYPE string DEFAULT 'pending'
  ASSERT $value INSIDE ['pending', 'paid', 'escrowed', 'released', 'forfeited']
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE INDEX IF NOT EXISTS distribution_batch_by_parent ON TABLE distribution_batch_item COLUMNS parent_batch_name;
DEFINE INDEX IF NOT EXISTS distribution_batch_by_original_item ON TABLE distribution_batch_item COLUMNS original_item_id;

-- 同一原始批次的各代追加共享一条事务写入记录，防止并发登记使用同一笔资金或未偿余额。
DEFINE TABLE IF NOT EXISTS distribution_supplemental_guard SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS revision ON TABLE distribution_supplemental_guard TYPE int DEFAULT 0;

DEFINE EVENT OVERWRITE distribution_batch_registration ON TABLE distribution_batch_item WHEN $event = 'CREATE' THEN {
  IF ($after.ruling_id.ruling_type ?? '') != 'distribution_approval'
    OR (bankruptcy_case:current.procedure_type ?? 'liquidation') != 'liquidation' OR $after.payout_status != 'pending'
    OR $after.receipt_no != NONE OR $after.escrow_receipt_no != NONE OR $after.judgment_note != NONE {
    THROW 'distribution batch: valid approval and pending execution required';
  };
  IF $after.disposition = 'payable' AND ($after.roster_id = NONE
    OR (SELECT VALUE id FROM ONLY creditor_payout_account WHERE roster_id = $after.roster_id LIMIT 1) = NONE
    OR array::any($after.submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])
    OR $after.roster_id.employee_claim_id.publicity_status = 'objected') {
    THROW 'distribution batch: payout unavailable';
  };
  LET $batch = SELECT ruling_id, parent_batch_name FROM ONLY distribution_batch_item
    WHERE batch_name = $after.batch_name AND id != $after.id LIMIT 1;
  IF $batch != NONE AND ($batch.ruling_id != $after.ruling_id OR $batch.parent_batch_name != $after.parent_batch_name) {
    THROW 'distribution batch: inconsistent batch registration';
  };
  IF $after.parent_batch_name = NONE {
    IF $after.original_item_id != NONE OR ($after.is_disputed_reserve = true AND $after.disposition != 'escrow_litigation') {
      THROW 'distribution batch: invalid original item';
    };
  } ELSE {
    LET $source_batch = SELECT batch_name, ruling_id, original_item_id FROM ONLY distribution_batch_item
      WHERE batch_name = $after.parent_batch_name LIMIT 1;
    LET $original = SELECT * FROM ONLY $after.original_item_id;
    IF $source_batch = NONE OR $source_batch.batch_name = $after.batch_name OR $source_batch.ruling_id != $after.ruling_id
      OR $original = NONE OR $original.batch_name != ($source_batch.original_item_id.batch_name ?? $source_batch.batch_name)
      OR $original.parent_batch_name != NONE OR $original.ruling_id != $after.ruling_id
      OR $original.payout_status = 'forfeited' OR $original.priority_tier NOTINSIDE ['第一顺位·职工', '第二顺位·税款', '第三顺位·普通']
      OR $original.priority_tier != $after.priority_tier OR $original.creditor_name != $after.creditor_name
      OR $original.roster_id != $after.roster_id OR $original.identity_hint != $after.identity_hint
      OR ($original.submission_ids ?? []) != ($after.submission_ids ?? [])
      OR $original.is_disputed_reserve != $after.is_disputed_reserve OR $after.allocated_amount <= 0
      OR ($after.disposition = 'payable' AND $original.is_disputed_reserve = true AND $original.payout_status != 'released')
      OR $after.disposition = 'subordinated_zero' {
      THROW 'distribution batch: invalid supplemental item';
    };
    LET $guard = type::record('distribution_supplemental_guard', $original.batch_name);
    UPSERT $guard SET revision = (revision ?? 0) + 1 RETURN NONE;
    LET $returned = (SELECT VALUE math::sum(math::round(allocated_amount * 100)) FROM distribution_batch_item
      WHERE batch_name = $source_batch.batch_name AND payout_status = 'forfeited' GROUP ALL)[0] ?? 0;
    LET $consumed = (SELECT VALUE math::sum(math::round(allocated_amount * 100)) FROM distribution_batch_item
      WHERE parent_batch_name = $source_batch.batch_name GROUP ALL)[0] ?? 0;
    LET $allocated = (SELECT VALUE math::sum(math::round(allocated_amount * 100)) FROM distribution_batch_item
      WHERE original_item_id = $original.id GROUP ALL)[0] ?? 0;
    IF $original.is_disputed_reserve = true AND array::len($original.submission_ids ?? []) > 0
      AND (SELECT VALUE id FROM ONLY distribution_batch_item
        WHERE (batch_name = $original.batch_name OR original_item_id.batch_name = $original.batch_name)
          AND is_disputed_reserve = true AND payout_status = 'forfeited'
          AND array::intersect(submission_ids ?? [], $original.submission_ids) != [] LIMIT 1) != NONE {
      THROW 'distribution batch: related disputed reserve forfeited';
    };
    IF $consumed > $returned
      OR (SELECT VALUE id FROM ONLY distribution_batch_item WHERE original_item_id = $original.id
        AND payout_status = 'forfeited' LIMIT 1) != NONE
      OR $allocated + math::round($original.allocated_amount * 100) > math::round($original.confirmed_amount * 100) {
      THROW 'distribution batch: supplemental funds or claim balance exceeded';
    };
  };
};

DEFINE EVENT OVERWRITE distribution_batch_no_delete ON TABLE distribution_batch_item WHEN $event = 'DELETE' THEN {
  THROW 'distribution batch: execution ledger cannot be deleted';
};

DEFINE EVENT OVERWRITE distribution_batch_receipt ON TABLE distribution_batch_item WHEN $event = 'UPDATE' THEN {
  LET $valid = ($before.payout_status = 'pending' AND $before.disposition = 'payable' AND $after.payout_status = 'paid')
    OR ($before.payout_status = 'pending' AND $before.disposition INSIDE ['escrow_litigation', 'escrow_unclaimed']
      AND $after.payout_status = 'escrowed')
    OR ($before.payout_status = 'escrowed' AND $after.payout_status INSIDE ['released', 'forfeited']
      AND $after.judgment_note != NONE);
  IF !$valid OR $after.allocated_amount <= 0 OR $after.receipt_no = NONE
    OR ($after.payout_status = 'escrowed' AND $after.escrow_receipt_no != $after.receipt_no)
    OR ($after.payout_status != 'escrowed' AND $after.escrow_receipt_no != $before.escrow_receipt_no)
    OR ($after.payout_status INSIDE ['paid', 'released']
      AND (array::any($before.submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])
        OR $before.roster_id.employee_claim_id.publicity_status = 'objected')) {
    THROW 'distribution batch: invalid receipt transition';
  };
  IF $after.payout_status = 'forfeited' {
    LET $guard = type::record('distribution_supplemental_guard', $after.original_item_id.batch_name ?? $after.batch_name);
    UPSERT $guard SET revision = (revision ?? 0) + 1 RETURN NONE;
  };
};

DEFINE TABLE OVERWRITE bankruptcy_case SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS court_approved_remuneration ON TABLE bankruptcy_case TYPE option<number>
  ASSERT $value = NONE OR $value >= 0
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS last_distribution_notice_date ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS claims_table_published_date ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS first_meeting_date ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS reorg_order_date ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS reorg_supervision_report ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=4000
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];

-- 工作台与每日提醒使用相同的公告、首场会议日期投影，保留会议档案原有访问边界。
DEFINE FUNCTION IF NOT EXISTS fn::bankruptcy_deadline_schedule() -> object {
  RETURN {
    first_meeting_date: <option<string>>(SELECT VALUE scheduled_at FROM ONLY roster_meeting ORDER BY scheduled_at LIMIT 1),
    filing_deadline: (SELECT filing_deadline, published_at FROM ONLY creditor_announcement
      WHERE status = 'published' AND category INSIDE ['acceptance', 'correction'] AND filing_deadline != NONE
      ORDER BY published_at DESC LIMIT 1).filing_deadline
  };
} PERMISSIONS NONE;
DEFINE API OVERWRITE '/internal/bankruptcy-deadline-schedule'
  FOR post PERMISSIONS WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']
    AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  THEN { RETURN { status: 200, body: fn::bankruptcy_deadline_schedule() }; } SECURITY DEFINER;

DEFINE TABLE IF NOT EXISTS reorg_investor SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS investor_name ON TABLE reorg_investor TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS investor_role ON TABLE reorg_investor TYPE string DEFAULT 'strategic'
  ASSERT $value INSIDE ['strategic', 'financial', 'restructuring'];
DEFINE FIELD IF NOT EXISTS committed_amount ON TABLE reorg_investor TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS deposit_amount ON TABLE reorg_investor TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS paid_amount ON TABLE reorg_investor TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS status ON TABLE reorg_investor TYPE string DEFAULT 'intended'
  ASSERT $value INSIDE ['intended', 'deposit_paid', 'performing', 'completed', 'defaulted'];
DEFINE FIELD IF NOT EXISTS contact_note ON TABLE reorg_investor TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 2000;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE reorg_investor TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE reorg_investor TYPE datetime VALUE time::now();
DEFINE EVENT OVERWRITE reorg_investor_no_delete ON TABLE reorg_investor WHEN $event = 'DELETE' THEN {
  THROW 'reorganization ledger: investor cannot be deleted';
};

DEFINE TABLE IF NOT EXISTS reorg_plan_milestone SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS installment_title ON TABLE reorg_plan_milestone TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS target_group ON TABLE reorg_plan_milestone TYPE string
  ASSERT $value INSIDE ['担保组', '职工组', '税款组', '普通组', '共益与费用', '全部组别'];
DEFINE FIELD IF NOT EXISTS due_date ON TABLE reorg_plan_milestone TYPE string
  ASSERT string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS planned_amount ON TABLE reorg_plan_milestone TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS actual_paid_amount ON TABLE reorg_plan_milestone TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS status ON TABLE reorg_plan_milestone TYPE string DEFAULT 'pending'
  ASSERT $value INSIDE ['pending', 'partial', 'completed', 'overdue', 'defaulted'];
DEFINE FIELD IF NOT EXISTS supervision_note ON TABLE reorg_plan_milestone TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 2000;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE reorg_plan_milestone TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE reorg_plan_milestone TYPE datetime VALUE time::now();
DEFINE EVENT OVERWRITE reorg_plan_milestone_no_delete ON TABLE reorg_plan_milestone WHEN $event = 'DELETE' THEN {
  THROW 'reorganization ledger: milestone cannot be deleted';
};

DEFINE FIELD OVERWRITE risk_type ON TABLE user_notification TYPE option<string> READONLY
  ASSERT $value = NONE OR $value INSIDE ['missing-material', 'due-within-seven-days', 'amount-anomaly', 'statutory-deadline']
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
