-- 会议文字记录与 AI 会议纪要。
-- 主持人浏览器在开启实时转写后建立 meeting_note（记录 id 用 SFU 房间号），并把每条定稿发言追加到 meeting_utterance；
-- 纪要由服务端以主持人的调用者会话生成并写回 meeting_note。工作区成员可读；只有主持人能写；名册会议网关一律不可见。
DEFINE TABLE IF NOT EXISTS meeting_note SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND host = fn::current_user()
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS kind ON TABLE meeting_note TYPE string READONLY
  ASSERT $value INSIDE ["private", "roster"];
DEFINE FIELD IF NOT EXISTS host ON TABLE meeting_note TYPE record<user> READONLY;
DEFINE FIELD IF NOT EXISTS title ON TABLE meeting_note TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
-- 主持人补充的会议背景、议程或术语说明，作为生成纪要的上下文。
DEFINE FIELD IF NOT EXISTS context ON TABLE meeting_note TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 4000;
DEFINE FIELD IF NOT EXISTS participants ON TABLE meeting_note TYPE array<object> DEFAULT [];
DEFINE FIELD IF NOT EXISTS participants.* ON TABLE meeting_note TYPE object;
DEFINE FIELD IF NOT EXISTS participants.*.id ON TABLE meeting_note TYPE string;
DEFINE FIELD IF NOT EXISTS participants.*.name ON TABLE meeting_note TYPE string;
DEFINE FIELD IF NOT EXISTS participants.*.role ON TABLE meeting_note TYPE string;
DEFINE FIELD IF NOT EXISTS started_at ON TABLE meeting_note TYPE datetime READONLY;
DEFINE FIELD IF NOT EXISTS ended_at ON TABLE meeting_note TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS minutes_status ON TABLE meeting_note TYPE string DEFAULT "none"
  ASSERT $value INSIDE ["none", "generating", "ready", "failed"];
DEFINE FIELD IF NOT EXISTS minutes ON TABLE meeting_note TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS minutes_model ON TABLE meeting_note TYPE option<string>;
DEFINE FIELD IF NOT EXISTS minutes_error ON TABLE meeting_note TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 500;
DEFINE FIELD IF NOT EXISTS minutes_at ON TABLE meeting_note TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE meeting_note TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS meeting_note_started ON TABLE meeting_note COLUMNS started_at;

-- 定稿发言只追加：记录 id 为 [房间号, 发言毫秒时间, 序号]，重复写入用 INSERT IGNORE 幂等。
DEFINE TABLE IF NOT EXISTS meeting_utterance SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  })
  FOR create WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND note.host = fn::current_user()
  })
  FOR update, delete NONE;
DEFINE FIELD IF NOT EXISTS note ON TABLE meeting_utterance TYPE record<meeting_note> READONLY;
DEFINE FIELD IF NOT EXISTS seq ON TABLE meeting_utterance TYPE int READONLY;
DEFINE FIELD IF NOT EXISTS speaker_id ON TABLE meeting_utterance TYPE string READONLY
  ASSERT string::len($value) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS speaker_name ON TABLE meeting_utterance TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS text ON TABLE meeting_utterance TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=4000;
DEFINE FIELD IF NOT EXISTS at ON TABLE meeting_utterance TYPE datetime READONLY;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE meeting_utterance TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX IF NOT EXISTS meeting_utterance_note ON TABLE meeting_utterance COLUMNS note, at;
