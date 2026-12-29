import { StringRecordId } from "surrealdb";
import { HttpError } from "../http-error";
import { toIsoDateTimeString } from "../db/surreal-values";
import type { ClaimsQueryable } from "./service";

type Row = Record<string, unknown>;
const invalid = () => new HttpError(409, "paper-conflict", "请重新核对成员、名册与代录进度");
export const noPaperTask = () => new HttpError(403, "paper-task-required", "请核对当前委托");
function ref(value: unknown, table: string) {
  if (typeof value !== "string" || !value.startsWith(table + ":") || !/^[^:\s]+:[^:\s]+$/u.test(value)) throw invalid();
  return new StringRecordId(value);
}

async function rows(db: ClaimsQueryable, sql: string, vars: Row = {}): Promise<Row[]> {
  const result = await db.query(sql + "; /* redact */", vars);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw invalid();
  return result[0];
}

export async function paperTasks(db: ClaimsQueryable, manager: boolean) {
  const tasks = await rows(db, `SELECT id, roster, member, creditor, identity_code, assigned_at
    FROM claim_paper_task WHERE state="open" ORDER BY assigned_at DESC`);
  const people = manager ? await rows(db, `SELECT id, display_name, email FROM user
    WHERE kind="human" AND disabled_at=NONE AND is_admin=false AND subject!=NONE`) : [];
  return {
    people: people.map(m => ({ id: String(m.id), name: String(m.display_name || m.email), email: String(m.email ?? "") })),
    tasks: tasks.map(t => ({ id: String(t.id), member: String(t.member), roster: String(t.roster),
      name: String(t.creditor), identity_code: String(t.identity_code), assigned: toIsoDateTimeString(t.assigned_at) })),
  };
}

export async function requirePaperTask(db: ClaimsQueryable, actor: string, roster: unknown, task: unknown) {
  if (!task) throw noPaperTask();
  const [found] = await rows(db, `SELECT id FROM claim_paper_task
    WHERE id=$task AND roster=$roster AND state="open" AND actor=$actor LIMIT 1`,
  { task: ref(task,"claim_paper_task"), roster: ref(roster,"creditor_roster"), actor });
  if (!found) throw noPaperTask();
  return String(found.id);
}

export async function managePaperTasks(db: ClaimsQueryable, actor: string, body: Row) {
  if (body.action === "withdraw") {
    const [saved] = await rows(db, `UPDATE $task SET state="withdrawn", closed_by=$actor,
      closed_at=time::now() WHERE state="open" RETURN id`, { task: ref(body.task,"claim_paper_task"), actor });
    if (!saved) throw invalid();
    return { ok: true };
  }
  const ids = body.rosters;
  if (!Array.isArray(ids) || !ids.length || ids.length>500 || new Set(ids).size!==ids.length) throw invalid();
  const rosters = ids.map(id => ref(id,"creditor_roster"));
  const member = ref(body.member,"user");
  try {
    await db.query(`BEGIN TRANSACTION;
      FOR $r IN $rosters {
        LET $slot = type::record("claim_paper_slot",record::id($r));
        IF $slot.task.state = "open" { THROW "paper-conflict"; };
        LET $t = CREATE ONLY claim_paper_task SET roster=$r, member=$member, actor=$member.subject,
          creditor=$r.name, identity_code=$r.identity_code, assigned_by=$actor, state="open";
        UPSERT $slot SET task=$t.id;
      };
      COMMIT TRANSACTION; /* redact */`, { actor, rosters, member });
  } catch { throw invalid(); }
  return { ok: true };
}
