import { readFile } from "node:fs/promises";
import type { PlatformContentSchemaClient } from "./schema";

/** Configuration values are parameters, never string-interpolated SQL. */
export async function defineContentReaderAccess(
  db: Pick<PlatformContentSchemaClient, "query">,
  config: { jwksUrl: string; issuer: string; audience: string },
): Promise<void> {
  const raw = await readFile(new URL("./reader-access.surql", import.meta.url), "utf8");
  const sql = raw.replace('"<__CONTENT_JWKS__>"', () => JSON.stringify(config.jwksUrl))
    .replaceAll('"<__CONTENT_AUDIENCE__>"', () => JSON.stringify(config.audience))
    .replace('"<__CONTENT_ISSUER__>"', () => JSON.stringify(config.issuer));
  await db.query(sql);
}


type ReaderConfig = { jwksUrl: string; issuer: string; audience: string };
type Queryable = Pick<PlatformContentSchemaClient, "query">;

/** Only the trusted formal source is prepared for comparison. Never normalize
 * the actual database definition, or discard arbitrary parentheses. */
function replaceKnown(source: string, from: string, to: string, count = 1): string {
  const parts = source.split(from);
  if (parts.length !== count + 1) throw new Error("Content reader access definition cannot be verified");
  return parts.join(to);
}

function canonicalLiteral(value: string): string {
  // The two verified INFO representations print uncomplicated strings with
  // single quotes. Unknown escaping formats are not a readiness proof.
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code <= 31 || code === 127 || char === "'" || char === '"' || char === "\\") {
      throw new Error("Content reader access definition cannot be verified");
    }
  }
  return `'${value}'`;
}

async function knownReaderDefinitions(config: ReaderConfig): Promise<[string, string]> {
  const raw = await readFile(new URL("./reader-access.surql", import.meta.url), "utf8");
  // Exact formatting observed in the real CI engine's INFO FOR DB result.
  // Work from the official source, replacing only these known complete fragments.
  let grouped = raw.trim().split(/\r?\n/u).map(line => line.trim()).join(" ");
  grouped = replaceKnown(grouped, "DEFINE ACCESS OVERWRITE content_reader ", "DEFINE ACCESS content_reader ");
  grouped = replaceKnown(grouped, " IN $token.aud", " INSIDE $token.aud");
  grouped = replaceKnown(grouped, " NOT IN $p.allowed_subjects", " NOTINSIDE $p.allowed_subjects");
  grouped = replaceKnown(grouped, 'THROW "content identity rejected";', "THROW 'content identity rejected'");
  grouped = replaceKnown(grouped, 'THROW "content projection rejected";', "THROW 'content projection rejected'");
  grouped = replaceKnown(grouped, '"active"', "'active'");
  grouped = replaceKnown(grouped, '"<__CONTENT_JWKS__>"', "'<__CONTENT_JWKS__>'");
  grouped = replaceKnown(grouped, '"<__CONTENT_ISSUER__>"', "'<__CONTENT_ISSUER__>'");
  grouped = replaceKnown(grouped, '"<__CONTENT_AUDIENCE__>"', "'<__CONTENT_AUDIENCE__>'", 2);
  if (!grouped.endsWith(";")) throw new Error("Content reader access definition cannot be verified");
  grouped = grouped.slice(0, -1);

  // The real printer elides exactly the redundant pair around this fixed AND
  // sub-expression before OR, because AND binds more tightly. Require the
  // complete known expression before deriving that one equivalent spelling.
  const withGroup = "IF ($token.aud != '<__CONTENT_AUDIENCE__>' AND !(type::is_array($token.aud) AND '<__CONTENT_AUDIENCE__>' INSIDE $token.aud)) OR";
  const withoutGroup = "IF $token.aud != '<__CONTENT_AUDIENCE__>' AND !(type::is_array($token.aud) AND '<__CONTENT_AUDIENCE__>' INSIDE $token.aud) OR";
  const ungrouped = replaceKnown(grouped, withGroup, withoutGroup);
  const literal = { JWKS: canonicalLiteral(config.jwksUrl), ISSUER: canonicalLiteral(config.issuer), AUDIENCE: canonicalLiteral(config.audience) };
  const render = (definition: string) => definition.replace(/'<__CONTENT_(JWKS|ISSUER|AUDIENCE)__>'/gu,
    (_match, key: keyof typeof literal) => literal[key]);
  return [render(grouped), render(ungrouped)];
}

/** Called only from startup readiness after another instance's migration. This
 * is not an authorization decision, and never writes or redefines the access. */
export async function assertContentReaderAccessReady(db: Queryable, config: ReaderConfig): Promise<void> {
  const result = await db.query("INFO FOR DB;");
  const info = Array.isArray(result) ? result[0] : undefined;
  const actual = info?.accesses?.content_reader;
  if (typeof actual !== "string") throw new Error("Content reader access definition is not ready");
  const [grouped, ungrouped] = await knownReaderDefinitions(config);
  if (actual !== grouped && actual !== ungrouped) throw new Error("Content reader access definition is not ready");
}
