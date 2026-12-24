-- 到期时单独保留的计票依据。系统库只存编号、时间和摘要，明细在工作区数据库（模板 111）。
-- used_at 有值表示有人在到期后投过票，归档固定按最近使用的一份计票。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_basis SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE roster_meeting_ballot_basis TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS database ON TABLE roster_meeting_ballot_basis TYPE string;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_basis TYPE string;
DEFINE FIELD IF NOT EXISTS digest ON TABLE roster_meeting_ballot_basis TYPE string
  ASSERT string::matches($value, '^[a-f0-9]{64}$');
DEFINE FIELD IF NOT EXISTS captured_at ON TABLE roster_meeting_ballot_basis TYPE datetime;
DEFINE FIELD IF NOT EXISTS cutoff ON TABLE roster_meeting_ballot_basis TYPE datetime;
DEFINE FIELD IF NOT EXISTS used_at ON TABLE roster_meeting_ballot_basis TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS roster_meeting_ballot_basis_meeting ON TABLE roster_meeting_ballot_basis FIELDS database, meeting;
