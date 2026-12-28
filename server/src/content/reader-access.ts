import { readFile } from "node:fs/promises";
import type { PlatformContentSchemaClient } from "./schema";

type ReaderConfig = { jwksUrl: string; issuer: string; audience: string };
type Queryable = Pick<PlatformContentSchemaClient, "query">;

/** Configuration values are parameters, never string-interpolated SQL. */
async function readerDefinition(config: ReaderConfig): Promise<string> {
  const raw = await readFile(new URL("./reader-access.surql", import.meta.url), "utf8");
  return raw.replace('"<__CONTENT_JWKS__>"', () => JSON.stringify(config.jwksUrl))
    .replaceAll('"<__CONTENT_AUDIENCE__>"', () => JSON.stringify(config.audience))
    .replace('"<__CONTENT_ISSUER__>"', () => JSON.stringify(config.issuer));
}

export async function defineContentReaderAccess(db: Queryable, config: ReaderConfig): Promise<void> {
  await db.query(await readerDefinition(config));
}

/** Compare the complete emitted definition (not a substring). The engine's INFO
 * representation drops OVERWRITE/trailing semicolons, prints single-quoted strings,
 * and canonicalizes IN / NOT IN. No permission predicate or literal is discarded. */
function definitionTokens(sql: string): string[] {
  const tokens = sql.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[a-zA-Z0-9_]+|[^\s]/gu) ?? [];
  const result: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.startsWith('"')) {
      result.push(`literal:${JSON.parse(token)}`);
    } else if (token.startsWith("'")) {
      // Surreal's literal printer escapes quotes and backslashes. Reject unknown
      // escape formats instead of comparing a potentially lossy normalization.
      const inner = token.slice(1, -1);
      if (/\\[^\\'"nrt]/u.test(inner)) throw new Error("Content reader access definition cannot be verified");
      result.push(`literal:${inner.replace(/\\([\\'"nrt])/gu, (_whole, escaped: string) => ({ n: "\n", r: "\r", t: "\t" }[escaped] ?? escaped))}`);
    } else if (token === "OVERWRITE" && i === 2 && tokens[0] === "DEFINE" && tokens[1] === "ACCESS") {
      continue;
    } else if (token === ";" && (tokens[i + 1] === "}" || i === tokens.length - 1)) {
      continue;
    } else if (token === "NOT" && tokens[i + 1] === "IN") {
      result.push("NOTINSIDE"); i++;
    } else {
      result.push(token === "IN" ? "INSIDE" : token);
    }
  }
  return result;
}

export async function assertContentReaderAccessReady(db: Queryable, config: ReaderConfig): Promise<void> {
  const result = await db.query("INFO FOR DB;");
  const info = Array.isArray(result) ? result[0] : undefined;
  const actual = info?.accesses?.content_reader;
  const expected = await readerDefinition(config);
  if (typeof actual !== "string" || JSON.stringify(definitionTokens(actual)) !== JSON.stringify(definitionTokens(expected))) {
    throw new Error("Content reader access definition is not ready");
  }
}
