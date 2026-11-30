-- 沿用 074 对名册会议网关的显式排除，重放 074 时保留此权限。
DEFINE TABLE IF NOT EXISTS creditor_announcement SCHEMAFULL
  PERMISSIONS
    FOR select, create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
      fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
    })
    FOR delete NONE;

DEFINE FIELD IF NOT EXISTS title ON TABLE creditor_announcement TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS category ON TABLE creditor_announcement TYPE string
  ASSERT $value INSIDE ["acceptance", "meeting", "correction", "general"];
DEFINE FIELD IF NOT EXISTS case_name ON TABLE creditor_announcement TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS debtor_name ON TABLE creditor_announcement TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS body_markdown ON TABLE creditor_announcement TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=24000;
DEFINE FIELD IF NOT EXISTS filing_deadline ON TABLE creditor_announcement TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS meeting_preview ON TABLE creditor_announcement TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 2000;
DEFINE FIELD IF NOT EXISTS contact_info ON TABLE creditor_announcement TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 1000;
DEFINE FIELD IF NOT EXISTS status ON TABLE creditor_announcement TYPE string DEFAULT "draft"
  ASSERT $value INSIDE ["draft", "published", "archived"];
DEFINE FIELD IF NOT EXISTS pinned ON TABLE creditor_announcement TYPE bool DEFAULT false;
DEFINE FIELD IF NOT EXISTS version ON TABLE creditor_announcement TYPE int DEFAULT 1 READONLY
  ASSERT $value >= 1;
DEFINE FIELD IF NOT EXISTS previous_version ON TABLE creditor_announcement TYPE option<record<creditor_announcement>> READONLY;
DEFINE FIELD IF NOT EXISTS published_at ON TABLE creditor_announcement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS created_by ON TABLE creditor_announcement TYPE option<string>
  VALUE fn::current_user().subject READONLY;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE creditor_announcement TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE creditor_announcement TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS creditor_announcement_public ON TABLE creditor_announcement COLUMNS status, pinned, published_at;

DEFINE EVENT IF NOT EXISTS creditor_announcement_publication_state ON TABLE creditor_announcement
  WHEN $event INSIDE ["CREATE", "UPDATE"] THEN {
    IF ($after.status = "published" AND $after.published_at = NONE)
      OR ($after.status != "published" AND $after.pinned) {
      THROW "creditor announcement: invalid publication state";
    };
  };

-- 公告读凭证仅供源站使用。重复迁移时保留现有凭证。
DEFINE TABLE IF NOT EXISTS creditor_announcement_reader SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS secret ON TABLE creditor_announcement_reader TYPE string;
INSERT INTO creditor_announcement_reader {
  id: creditor_announcement_reader:origin,
  secret: <string>rand::uuid::v4() + <string>rand::uuid::v4()
} ON DUPLICATE KEY UPDATE secret = secret RETURN NONE;

-- 请求只可选择同一工作区的公开公告投影，凭证在读取业务数据前核验。
DEFINE API OVERWRITE '/internal/creditor-announcements'
  FOR post
    MIDDLEWARE api::timeout(5s), api::req::max_body(1024), api::req::body("json"), api::res::body("json")
    PERMISSIONS FULL THEN {
    LET $secret = SELECT VALUE secret FROM ONLY creditor_announcement_reader:origin;
    IF $secret = NONE OR $request.body.proof != $secret { RETURN { status: 404 }; };
    LET $summary = $request.body.summary = true;
    LET $announcements = IF $summary {
      SELECT title, case_name, debtor_name, filing_deadline, meeting_preview, contact_info, pinned, published_at
      FROM creditor_announcement
      WHERE status = "published"
      ORDER BY pinned DESC, published_at DESC LIMIT 1
    } ELSE {
      SELECT title, category, case_name, debtor_name, body_markdown, filing_deadline, meeting_preview, contact_info,
        pinned, version, published_at
      FROM creditor_announcement
      WHERE status = "published"
      ORDER BY pinned DESC, published_at DESC
    };
    RETURN { status: 200, body: $announcements };
  } SECURITY DEFINER;

-- 工作区真人成员可查看正式会议统计，会议配置和邀请仍受名册会议权限约束。
DEFINE API OVERWRITE '/internal/creditor-case-meetings'
  FOR post PERMISSIONS WHERE session::ac() INSIDE ["admin", "participant"]
    AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  THEN {
    RETURN { status: 200, body: {
      total: (SELECT VALUE count() FROM roster_meeting GROUP ALL)[0] ?? 0,
      latest: (SELECT title, scheduled_at, id FROM roster_meeting
        WHERE status = "open" ORDER BY scheduled_at DESC, id DESC LIMIT 1)[0]
    } };
  } SECURITY DEFINER;
