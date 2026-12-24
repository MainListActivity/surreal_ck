-- 到期时单独保留的计票依据明细。写入后不再改动，续费后的快照刷新不会覆盖。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_basis SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_basis TYPE record<roster_meeting>;
DEFINE FIELD IF NOT EXISTS content ON TABLE roster_meeting_ballot_basis TYPE string;

DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_basis_part SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS basis ON TABLE roster_meeting_ballot_basis_part TYPE record<roster_meeting_ballot_basis>;
DEFINE FIELD IF NOT EXISTS content ON TABLE roster_meeting_ballot_basis_part TYPE string;
DEFINE FIELD IF NOT EXISTS digest ON TABLE roster_meeting_ballot_basis_part TYPE string;
DEFINE INDEX IF NOT EXISTS roster_meeting_ballot_basis_part_basis ON TABLE roster_meeting_ballot_basis_part FIELDS basis;
