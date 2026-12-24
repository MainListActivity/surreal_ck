-- 表决快照巡检已发出、尚未恢复的告警。后端重启后据此去重并发送恢复通知。
-- 只保存工作区与会议的内部编号和时间。
DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_alert SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS kind ON TABLE roster_meeting_ballot_alert TYPE string ASSERT $value INSIDE ['loop', 'workspace', 'missing'];
DEFINE FIELD IF NOT EXISTS database ON TABLE roster_meeting_ballot_alert TYPE option<string>;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_ballot_alert TYPE option<string>;
DEFINE FIELD IF NOT EXISTS opened_at ON TABLE roster_meeting_ballot_alert TYPE datetime DEFAULT time::now();
