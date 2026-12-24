-- 表决资格与内容快照的明细。只由后端固定事务写入，摘要另存系统库核对。
-- content 为规范化 JSON，摘要直接取其 SHA-256，避免读写往返改变类型。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_snapshot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_snapshot TYPE record<roster_meeting>;
DEFINE FIELD IF NOT EXISTS content ON TABLE roster_meeting_ballot_snapshot TYPE string;
DEFINE FIELD IF NOT EXISTS captured_at ON TABLE roster_meeting_ballot_snapshot TYPE datetime;

-- 名册按固定分组保存，刷新时只改写有变化的分组。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_snapshot_part SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_snapshot_part TYPE record<roster_meeting>;
DEFINE FIELD IF NOT EXISTS content ON TABLE roster_meeting_ballot_snapshot_part TYPE string;
DEFINE FIELD IF NOT EXISTS digest ON TABLE roster_meeting_ballot_snapshot_part TYPE string;
DEFINE INDEX IF NOT EXISTS roster_meeting_ballot_snapshot_part_meeting ON TABLE roster_meeting_ballot_snapshot_part FIELDS meeting;
