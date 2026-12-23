import { retryAtomicConflict } from "./atomic-conflict-retry";

export type MigrationSqlClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

const BEGIN_HEAD = /^BEGIN(?:\s+TRANSACTION)?$/iu;
const END_HEAD = /^(?:COMMIT|CANCEL)(?:\s+TRANSACTION)?$/iu;

function statementHead(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/--.*?$/gmu, "").trim();
}

/** Split migration SQL into retry units: one top-level statement, or one BEGIN..COMMIT/CANCEL block. */
export function splitMigrationRetryUnits(sql: string): string[] {
  const statements = splitTopLevelStatements(sql);
  const units: string[] = [];
  let transaction: string[] | undefined;

  for (const statement of statements) {
    const head = statementHead(statement).split(/\s+/u).slice(0, 2).join(" ");
    if (BEGIN_HEAD.test(head)) {
      if (transaction) throw new Error("nested BEGIN in migration SQL");
      transaction = [statement];
      continue;
    }
    if (END_HEAD.test(head)) {
      if (!transaction) {
        units.push(terminate(statement));
        continue;
      }
      transaction.push(statement);
      units.push(`${transaction.join(";\n")};`);
      transaction = undefined;
      continue;
    }
    if (transaction) {
      transaction.push(statement);
      continue;
    }
    units.push(terminate(statement));
  }

  if (transaction) throw new Error("unclosed transaction in migration SQL");
  return units;
}

function terminate(statement: string): string {
  const trimmed = statement.trim();
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

function splitTopLevelStatements(sql: string): string[] {
  const statements: string[] = [];
  let buffer = "";
  let depth = 0;
  let inString: string | undefined;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    const next = sql[index + 1];

    if (inLineComment) {
      buffer += char;
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      buffer += char;
      if (char === "*" && next === "/") {
        buffer += next;
        index += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (inString) {
      buffer += char;
      if (char === "\\" && index + 1 < sql.length) {
        buffer += sql[index + 1];
        index += 1;
        continue;
      }
      if (char === inString) inString = undefined;
      continue;
    }
    if (char === "-" && next === "-") {
      inLineComment = true;
      buffer += char;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      buffer += char;
      continue;
    }
    if (char === "'" || char === "\"" || char === "`") {
      inString = char;
      buffer += char;
      continue;
    }
    if (char === "{") {
      depth += 1;
      buffer += char;
      continue;
    }
    if (char === "}") {
      depth = Math.max(0, depth - 1);
      buffer += char;
      continue;
    }
    if (char === ";" && depth === 0) {
      const statement = buffer.trim();
      if (statement) statements.push(statement);
      buffer = "";
      continue;
    }
    buffer += char;
  }

  const trailing = buffer.trim();
  if (trailing) statements.push(trailing);
  return statements;
}

export type MigrationStatementFailure = Error & {
  migrationVersion: number;
  statementIndex: number;
};

/** Preserve the original error object and record which migration statement exhausted retries. */
export function annotateMigrationError(
  error: unknown,
  migrationVersion: number,
  statementIndex: number,
): never {
  const prefix = `migration v${migrationVersion} statement ${statementIndex}`;
  if (error instanceof Error) {
    const annotated = error as MigrationStatementFailure;
    annotated.migrationVersion = migrationVersion;
    annotated.statementIndex = statementIndex;
    if (!annotated.message.startsWith(prefix)) {
      annotated.message = `${prefix}: ${annotated.message}`;
    }
    throw annotated;
  }
  const wrapped = new Error(`${prefix}: ${String(error)}`) as MigrationStatementFailure;
  wrapped.migrationVersion = migrationVersion;
  wrapped.statementIndex = statementIndex;
  throw wrapped;
}

/**
 * Retry each idempotent statement or whole transaction on definite conflicts.
 * Empty / comment-only scripts fall back to executing the original SQL once.
 */
export async function runMigrationSqlWithConflictRetry(
  db: MigrationSqlClient,
  sql: string,
  migrationVersion: number,
  maxAttempts?: number,
): Promise<void> {
  const units = splitMigrationRetryUnits(sql);
  const effective = units.length > 0 ? units : [sql];
  for (const [index, unit] of effective.entries()) {
    try {
      await retryAtomicConflict(() => db.query(unit), undefined, maxAttempts);
    } catch (error) {
      annotateMigrationError(error, migrationVersion, index + 1);
    }
  }
}
