-- 会议计票基数网关返回名册名称、身份匹配键及案件债权核定记录，供参会页身份提示与归档统一按案件核定口径计票。
DEFINE API OVERWRITE '/internal/roster-meeting/voting-basis'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$request.body.meeting;
    IF $meeting = NONE { RETURN { status: 404 }; };
    LET $sheet = SELECT table_name, column_defs FROM ONLY $meeting.roster_sheet WHERE workbook.id != NONE;
    IF $sheet = NONE OR !string::matches($sheet.table_name, '^[a-z][a-z0-9_]{0,62}$') { RETURN { status: 404 }; };
    LET $standard_weight = ($sheet.column_defs ?? []).filter(|$column|
      $column.key = 'voting_weight' AND $column.field_type IN ['number', 'decimal']);
    LET $weight = $meeting.vote_weight_key ?? $standard_weight[0].key;
    LET $procedure_type = bankruptcy_case:current.procedure_type;
    LET $threshold = $meeting.voting_settings.threshold ?? $procedure_type;
    RETURN {
      status: 200,
      body: {
        procedureType: $procedure_type,
        votingSettings: $meeting.voting_settings,
        hasWeightField: $weight != NONE,
        employeeTotalAmount: IF $threshold IN ['reorganization', 'reorganization_grouped'] {
          (SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL)[0]
        },
        rows: (SELECT id, $this[$meeting.display_field] AS name,
          IF $weight != NONE { $this[$weight] } AS voting_weight,
          reorg_group_summary,
          ($sheet.table_name = 'creditor_roster' AND employee_claim_id != NONE) AS employee_only,
          identity_code, identity_number,
          IF $meeting.check_field != NONE { $this[$meeting.check_field] } AS check_value
          FROM type::table($sheet.table_name) ORDER BY id LIMIT 10001),
        claimSubmissions: (SELECT id, roster_id, identity_code, claim_items FROM claim_submission WHERE status != 'draft'),
        claimDecisions: (SELECT submission_id, version, confirmed_principal, confirmed_interest, confirmed_penalty,
          unconfirmed_amount, temporary_voting_weight, item_decisions FROM claim_decision)
      }
    };
  } SECURITY DEFINER;
