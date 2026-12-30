DEFINE FIELD IF NOT EXISTS creation_zone ON TABLE roster_meeting TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=80;
DEFINE FIELD IF NOT EXISTS creation_zone ON TABLE meeting_note TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=80;
DEFINE FIELD IF NOT EXISTS deadline_zone ON TABLE meeting_note TYPE option<string>
  VALUE $before ?? $value
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=80;
