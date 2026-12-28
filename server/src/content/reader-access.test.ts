import { expect, test } from "bun:test";
import { assertContentReaderAccessReady } from "./reader-access";

const config = { jwksUrl: "https://idp.example.invalid/jwks", issuer: "https://idp.example.invalid", audience: "synthetic-app" };
// Complete synthetic INFO rendering independently observed in the real CI engine.
const canonical = "DEFINE ACCESS content_reader ON DATABASE TYPE RECORD WITH JWT URL 'https://idp.example.invalid/jwks' AUTHENTICATE { IF $token.aud != 'synthetic-app' AND !(type::is_array($token.aud) AND 'synthetic-app' INSIDE $token.aud) OR $token.iss != 'https://idp.example.invalid' OR $token.exp <= time::unix(time::now()) OR $token.exp > time::unix(time::now()) + 900 { THROW 'content identity rejected' }; LET $p = (SELECT * FROM content_authorization_projection WHERE workspace_id = $token.workspace_id AND revision = $token.entitlement_revision LIMIT 1)[0]; IF $p = NONE OR $p.status != 'active' OR $token.sub NOTINSIDE $p.allowed_subjects OR $p.confirmed_until <= time::now() OR $p.confirmed_until > $p.confirmed_at + 15m { THROW 'content projection rejected' }; RETURN $p.id; } DURATION FOR TOKEN 15m, FOR SESSION 15m";
const audience = "IF $token.aud != 'synthetic-app' AND !(type::is_array($token.aud) AND 'synthetic-app' INSIDE $token.aud) OR";
const groupedAudience = "IF ($token.aud != 'synthetic-app' AND !(type::is_array($token.aud) AND 'synthetic-app' INSIDE $token.aud)) OR";
const grouped = canonical.replace(audience, groupedAudience);

function metadata(definition?: string) {
  return { async query(sql: string) {
    expect(sql).toBe("INFO FOR DB;");
    return [{ accesses: definition === undefined ? {} : { content_reader: definition } }];
  } };
}

test("reader readiness accepts precisely both known complete definitions without writes", async () => {
  expect(grouped).not.toBe(canonical);
  await assertContentReaderAccessReady(metadata(grouped), config);
  await assertContentReaderAccessReady(metadata(canonical), config);
});

test("reader readiness rejects changed predicate metadata", async () => {
  const changed = canonical.replace("$p.confirmed_until <= time::now()", "$p.confirmed_until < time::now()");
  expect(changed).not.toBe(canonical);
  await expect(assertContentReaderAccessReady(metadata(changed), config)).rejects.toThrow("not ready");
});

test("reader readiness rejects changed literal metadata", async () => {
  const changed = canonical.replace("synthetic-app", "different-app");
  expect(changed).not.toBe(canonical);
  await expect(assertContentReaderAccessReady(metadata(changed), config)).rejects.toThrow("not ready");
});

test("reader readiness rejects changed duration metadata", async () => {
  const changed = canonical.replace("FOR SESSION 15m", "FOR SESSION 14m");
  expect(changed).not.toBe(canonical);
  await expect(assertContentReaderAccessReady(metadata(changed), config)).rejects.toThrow("not ready");
});

test("reader readiness rejects missing or empty definition metadata", async () => {
  await expect(assertContentReaderAccessReady(metadata(), config)).rejects.toThrow("not ready");
  await expect(assertContentReaderAccessReady(metadata(""), config)).rejects.toThrow("not ready");
});

test("reader readiness rejects differently grouped predicate metadata", async () => {
  // A static fake INFO response only: no alternate definition is ever installed
  // in a database. Moving parentheses changes expression grouping, not merely
  // the engine's known redundant parenthesis pair.
  const changed = canonical.replace("AND !(type::is_array($token.aud)", "AND (!(type::is_array($token.aud)")
    .replace("$token.iss != 'https://idp.example.invalid' OR", "$token.iss != 'https://idp.example.invalid') OR");
  expect(changed).not.toBe(canonical);
  expect(changed).not.toBe(grouped);
  await expect(assertContentReaderAccessReady(metadata(changed), config)).rejects.toThrow("not ready");
});


test("reader readiness rejects exactly the same unsupported ASCII literal encodings", async () => {
  // Compare fake INFO metadata only. The changed config is never installed or
  // used for authorization, and even permitted characters still have to match
  // the complete expected definition (this fixture intentionally differs).
  for (let code = 0; code <= 127; code++) {
    const unsupported = code <= 31 || code === 127 || code === 34 || code === 39 || code === 92;
    await expect(assertContentReaderAccessReady(metadata(canonical), {
      ...config, audience: config.audience + String.fromCodePoint(code),
    })).rejects.toThrow(unsupported ? "cannot be verified" : "not ready");
  }
  await expect(assertContentReaderAccessReady(metadata(canonical), {
    ...config, audience: config.audience + String.fromCodePoint(0x1F600),
  })).rejects.toThrow("not ready");
});
