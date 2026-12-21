import { DateTime, RecordId } from "surrealdb";
import type { Queryable } from "../test-subjects/store";
import { dateTimeTimestamp } from "../db/surreal-values";

export type TestKitLoginProtection = Readonly<{ emails: readonly string[]; subjects: readonly string[]; slugs: readonly string[] }>;

type FixtureProof = Readonly<{
  subject: string;
  agent: string;
  email: string;
}>;

const DENIED = "test_kit_login_denied";

function protectedParams(policy: TestKitLoginProtection) {
  return { protectedEmails: [...policy.emails], protectedSubjects: [...policy.subjects], protectedSlugs: [...policy.slugs] };
}

// Lock the exact registry record so purge/renew and this operation cannot both
// commit against conflicting fixture state. Team fork point SELECT FOR UPDATE.
const fixtureGuard = (originSource: string, expiryCondition: string) => `
  LET $found = (SELECT VALUE id FROM test_subject WHERE subject = $subject LIMIT 1)[0];
  IF $found = NONE THEN THROW "${DENIED}" END;
  LET $fixture = SELECT * FROM ONLY $found FOR UPDATE;
  IF $fixture = NONE OR $fixture.subject != $subject OR $fixture.origin != ${originSource}
    OR $fixture.email != $email OR $fixture.expires_at <= time::now() OR $fixture.purge_in_progress = true
    OR $subject IN $protectedSubjects OR string::lowercase($email) IN $protectedEmails
    OR ${expiryCondition} THEN THROW "${DENIED}" END;
  LET $heldOwner = SELECT VALUE id FROM workspace WHERE owner_subject = $subject AND slug IN $protectedSlugs LIMIT 1;
  LET $heldMember = SELECT VALUE id FROM user_workspace_index WHERE subject = $subject AND workspace.slug IN $protectedSlugs LIMIT 1;
  IF array::len($heldOwner) > 0 OR array::len($heldMember) > 0 THEN THROW "${DENIED}" END;
`;

export async function fixtureLoginRevision(db: Queryable, subject: string): Promise<string> {
  const result = await db.query(
    "SELECT VALUE issue_id FROM $record;", { record: new RecordId("test_kit_login_link", subject) },
  );
  const revision = Array.isArray(result) && Array.isArray(result[0]) ? result[0][0] : null;
  return typeof revision === "string" ? revision : "";
}

export async function issueFixtureLogin(
  db: Queryable,
  proof: FixtureProof & { tokenHash: string; challengeHash: string; expiresAt: Date; expectedRevision: string },
  protections: TestKitLoginProtection,
): Promise<void> {
  // A point guard also covers the not-yet-present row with the production fork.
  // All rotations write the same record. There is never more than one live link.
  await db.query(
    `BEGIN TRANSACTION;
       LET $locked = SELECT * FROM ONLY $ticket FOR UPDATE;
       IF ($locked.issue_id ?? "") != $expectedRevision THEN THROW "${DENIED}" END;
       ${fixtureGuard("$origin", "$expires <= time::now() OR $fixture.expires_at < $expires")}
       UPSERT $ticket CONTENT {
         subject: $subject, agent: $agent, email: $email, token_hash: $tokenHash, issue_id: $issueId,
         challenge_hash: $challengeHash, expires_at: $expires, issued_at: time::now(), consumed_at: NONE
       } RETURN NONE;
       CREATE test_kit_login_audit SET subject = $subject, agent = $agent, action = "issued", occurred_at = time::now() RETURN NONE;
     COMMIT TRANSACTION;`,
    {
      ...protectedParams(protections), ...proof, origin: "test-kit:" + proof.agent,
      ticket: new RecordId("test_kit_login_link", proof.subject), expires: new DateTime(proof.expiresAt), issueId: crypto.randomUUID(),
    },
  );
}

export async function consumeFixtureLogin(
  db: Queryable, proof: { tokenHash: string; challengeHash: string }, protections: TestKitLoginProtection,
): Promise<{ subject: string; expiresAt: unknown } | null> {
  const peek = await db.query(
    "SELECT subject, expires_at FROM test_kit_login_link WHERE token_hash = $hash LIMIT 1;",
    { hash: proof.tokenHash },
  );
  const candidate = Array.isArray(peek) && Array.isArray(peek[0]) ? peek[0][0] : null;
  const expiryMs = dateTimeTimestamp(candidate?.expires_at);
  if (!candidate || typeof candidate.subject !== "string" || expiryMs <= 0) return null;
  // Return the candidate only after this transaction commits. The advisory
  // read is not an authorization: both the record and fixture are locked
  // and compared again. Any denied or conflicting claim throws and rolls back.
  await db.query(
    `BEGIN TRANSACTION;
       LET $old = SELECT * FROM ONLY $ticket FOR UPDATE;
       IF $old = NONE OR $old.subject != $subject OR $old.token_hash != $tokenHash
         OR $old.challenge_hash != $challengeHash OR $old.expires_at != $peekExpiry
         OR $old.expires_at <= time::now() OR $old.consumed_at != NONE THEN THROW "${DENIED}" END;
       LET $email = $old.email;
       LET $origin = string::concat("test-kit:", $old.agent);
       ${fixtureGuard("$origin", "$fixture.expires_at < $old.expires_at")}
       CREATE test_kit_login_audit SET subject = $subject, agent = $old.agent, action = "consumed", occurred_at = time::now() RETURN NONE;
       UPDATE $ticket SET consumed_at = time::now() RETURN NONE;
     COMMIT TRANSACTION;`,
    { ...proof, ...protectedParams(protections), subject: candidate.subject, peekExpiry: new DateTime(new Date(expiryMs)),
      ticket: new RecordId("test_kit_login_link", candidate.subject) },
  );
  return { subject: candidate.subject, expiresAt: candidate.expires_at };
}
