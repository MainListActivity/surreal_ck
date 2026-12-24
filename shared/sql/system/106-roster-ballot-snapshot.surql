-- 名册表决的到期续投凭据。系统库只保存编号、时间和摘要，明细留在工作区数据库。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_snapshot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE roster_meeting_ballot_snapshot TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS database ON TABLE roster_meeting_ballot_snapshot TYPE string;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_snapshot TYPE string;
DEFINE FIELD IF NOT EXISTS digest ON TABLE roster_meeting_ballot_snapshot TYPE string
  ASSERT string::matches($value, '^[a-f0-9]{64}$');
DEFINE FIELD IF NOT EXISTS revision ON TABLE roster_meeting_ballot_snapshot TYPE int ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS captured_at ON TABLE roster_meeting_ballot_snapshot TYPE datetime;

-- 到期前已完成核验并获准入场的参会凭证。首次登记后不再改写。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_voter SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE roster_meeting_ballot_voter TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS database ON TABLE roster_meeting_ballot_voter TYPE string;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_voter TYPE string;
DEFINE FIELD IF NOT EXISTS pass ON TABLE roster_meeting_ballot_voter TYPE string;
DEFINE FIELD IF NOT EXISTS admitted_at ON TABLE roster_meeting_ballot_voter TYPE datetime;
DEFINE INDEX IF NOT EXISTS roster_meeting_ballot_voter_meeting ON TABLE roster_meeting_ballot_voter FIELDS database, meeting;
