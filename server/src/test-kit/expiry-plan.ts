import { createHash } from "node:crypto";
import { StringRecordId } from "surrealdb";
import { dateTimeTimestamp } from "../db/surreal-values";
import { testKitInviteKey } from "./provision-state";
import type { Queryable } from "../test-subjects/store";
import { needsWorkspaceMarkerReview, reviewWorkspaceMarkers, type WorkspaceMarkerReview } from "../test-subjects/workspace-marker-guard";

const DAY = 86_400_000;
const CAP = 500;
const QA = /^qa-[a-z0-9-]{1,90}@qa\.maplayer\.top$/i;
// Operator-managed holds are deployment data; do not publish production fixture names in this repository.
export function parseExpiryHolds(value: string | undefined): string[] {
  const slugs = (value ?? "")
    .trim()
    .split(/[\s,]+/u)
    .filter(Boolean);
  if (slugs.length > 100 || slugs.some((s) => !/^qa-[a-z0-9-]{1,80}$/.test(s)))
    throw new Error("invalid_expiry_holds");
  return [...new Set(slugs)].sort();
}
// Never tear down a workspace billed to another account, or an account that backs another workspace.
// $bids and $ids are verified record IDs, not caller-supplied strings. Used by preview AND the mutation fence.
export const otherBillingEvidence = `
  array::len((SELECT id FROM quota_subscription_item WHERE
    (workspace IN $ids AND subscription NOT IN (SELECT VALUE id FROM quota_subscription WHERE billing_account IN $bids))
    OR (workspace NOT IN $ids AND subscription IN (SELECT VALUE id FROM quota_subscription WHERE billing_account IN $bids)) LIMIT 1))>0 OR
  array::len((SELECT id FROM paddle_checkout_claim WHERE workspace IN $ids LIMIT 1))>0 OR
  array::len((SELECT id FROM billing_subscription WHERE quota_claim.workspace IN $ids LIMIT 1))>0 OR
  array::len((SELECT id FROM billing_transaction WHERE quota_claim.workspace IN $ids LIMIT 1))>0`;
export type Row = Record<string, unknown>;
export type ClaimEvidence = {
  origin: string;
  email: string;
  ids: string[];
  names: string[];
  people: string[];
  accounts: string[];
};
export type Mode = "eligible" | "not_due" | "held";
export type Candidate = {
  subject: string;
  workspaces: string[];
  basis: "explicit" | "legacy_7d" | "unknown";
  at: string | null;
  mode: Mode;
  reason: string;
  markerReview?: WorkspaceMarkerReview;
  workspacesSkipped?: number;
};
export type ExpiryDeps = {
  db: Queryable;
  wsDb: (name: string) => Promise<Queryable>;
  now: Date;
  idp: (subject: string, write: boolean) => Promise<boolean>;
  protectedEmails: readonly string[];
  protectedSubjects: readonly string[];
  protectedSlugs?: readonly string[];
};
export function protectionFingerprint(
  d: Pick<ExpiryDeps, "protectedEmails" | "protectedSubjects" | "protectedSlugs">,
) {
  const sorted = (xs: readonly string[]) => [...new Set(xs)].sort();
  return createHash("sha256")
    .update(
      JSON.stringify([
        1,
        sorted(d.protectedSlugs ?? []),
        sorted(d.protectedSubjects),
        sorted(d.protectedEmails.map((x) => x.trim().toLowerCase())),
      ]),
    )
    .digest("hex");
}
export async function readRows(db: Queryable, sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
  const r = await db.query(sql, params);
  if (
    !Array.isArray(r) ||
    r.length !== 1 ||
    !Array.isArray(r[0]) ||
    r[0].some((x: unknown) => !x || typeof x !== "object")
  )
    throw new Error("expiry_evidence_unavailable");
  return r[0] as Row[];
}
export function age(expiry: unknown, created: unknown) {
  // An invalid explicit date is not "missing": don't fall back and make a bad row deletable.
  if (expiry !== undefined && expiry !== null) {
    const at = dateTimeTimestamp(expiry);
    return { at, basis: at > 0 ? ("explicit" as const) : ("unknown" as const) };
  }
  const c = dateTimeTimestamp(created);
  return { at: c > 0 ? c + 7 * DAY : 0, basis: c > 0 ? ("legacy_7d" as const) : ("unknown" as const) };
}
const allowedOrigin = (s: unknown): s is string => typeof s === "string" && /^test-kit:[^:\s]{1,128}$/.test(s);
const name = (x: unknown) => (typeof x === "string" && /^qa-[a-z0-9-]{1,80}$/.test(x) ? x : "[synthetic]");
const reserved = (d: ExpiryDeps, slug: unknown) =>
  typeof slug === "string" && (d.protectedSlugs ?? []).includes(slug);
const protectedSubject = (d: ExpiryDeps, r: Row): boolean =>
  d.protectedSubjects.includes(String(r.subject)) ||
  d.protectedEmails.some((e) => e.toLowerCase() === String(r.email).toLowerCase()) ||
  reserved(d, String(r.email).toLowerCase().split("@")[0]);
async function overlaps(db: Queryable, q: string, arg: Record<string, unknown>): Promise<boolean> {
  return (await readRows(db, q, arg)).length !== 0;
}
export async function classify(
  d: ExpiryDeps,
  subject: string,
  ownClaim?: string,
  evidence?: ClaimEvidence,
): Promise<Candidate> {
  const idp = new Map<string, boolean>();
  const check = async (id: string) => {
    if (!idp.has(id)) idp.set(id, await d.idp(id, false));
    return idp.get(id) === true;
  };
  if (!/^[a-z0-9_-]{1,96}$/i.test(subject))
    return {
      subject: "[unattributed]",
      workspaces: [],
      basis: "unknown",
      at: null,
      mode: "held",
      reason: "owner_provenance_missing",
    };
  const response: Candidate = {
    subject,
    workspaces: [],
    basis: "unknown",
    at: null,
    mode: "held",
    reason: "not_test_subject",
  };
  const hold = (reason: string): Candidate => ({ ...response, mode: "held", reason });
  const sub = await readRows(
    d.db,
    `SELECT subject, email, origin, expires_at, created_at, purge_in_progress, expiry_claim
    FROM test_subject WHERE subject = $subject LIMIT 2;`,
    { subject },
  );
  const all = await readRows(
    d.db,
    `SELECT id, slug, db_name, owner_subject, status, test_origin, test_expires_at, created_at FROM workspace WHERE owner_subject = $subject LIMIT 501;`,
    { subject },
  );
  response.workspaces = all
    .filter((w) => allowedOrigin(w.test_origin))
    .map((w) => name(w.slug))
    .sort();
  if (all.length > CAP) return hold("inventory_limit");
  // Counts cover every owned workspace, even ones omitted from the display-safe list.
  const markerReview=reviewWorkspaceMarkers(all,sub);
  if(needsWorkspaceMarkerReview(markerReview)) {response.markerReview=markerReview;response.workspacesSkipped=all.length;}
  if (sub.length !== 1 || !allowedOrigin(sub[0]!.origin)) return hold("owner_provenance_missing");
  const s = sub[0]!;
  const a = age(s.expires_at, s.created_at);
  response.basis = a.basis;
  response.at = a.at ? new Date(a.at).toISOString() : null;
  if (protectedSubject(d, s) || all.some((w) => reserved(d, w.slug))) return hold("protected_fixture");
  if(needsWorkspaceMarkerReview(markerReview)) return hold("workspace_marker_unverified");
  if (s.purge_in_progress === true && !(ownClaim && s.expiry_claim === ownClaim))
    return hold("other_purge_in_progress");
  if (!a.at) return hold("unknown_date");
  if (a.at > d.now.getTime()) return { ...response, mode: "not_due", reason: "subject_not_due" };
  if (!QA.test(String(s.email)) || !(await check(subject))) return hold("idp_source_not_verified");
  if (
    (await overlaps(
      d.db,
      `SELECT id FROM test_subject_purge_audit WHERE subject=$subject AND action="idp_user_preserved" LIMIT 1;`,
      { subject },
    )) ||
    (await overlaps(d.db, `SELECT id FROM platform_operator WHERE subject=$subject LIMIT 1;`, { subject }))
  )
    return hold("operator_or_preserve");
  if (
    all.some(
      (w) =>
        w.test_origin !== s.origin ||
        !["active", ...(ownClaim && s.expiry_claim === ownClaim ? ["archived"] : [])].includes(String(w.status)) ||
        !/^ws_[a-zA-Z0-9_]+$/.test(String(w.db_name)),
    )
  )
    return hold("workspace_provenance_or_status");
  if (
    all.some((w) => {
      const at=dateTimeTimestamp(w.test_expires_at);
      return !at || at > d.now.getTime();
    })
  )
    return hold("workspace_unknown_or_not_due");
  const enrollment = await readRows(
    d.db,
    `SELECT operator_subject,email,idp_user_id,status,test_kit_purged_at FROM ops_invitation WHERE idempotency_key=$key LIMIT 2;`,
    { key: testKitInviteKey(String(s.email)) },
  );
  if (
    enrollment.length > 1 ||
    enrollment.some(
      (x) =>
        x.operator_subject !== String(s.origin).slice("test-kit:".length) ||
        (x.email && String(x.email).toLowerCase() !== String(s.email).toLowerCase()) ||
        (x.idp_user_id && x.idp_user_id !== subject) ||
        x.status !== "completed" ||
        x.test_kit_purged_at,
    )
  )
    return hold("invitation_not_confirmed_or_in_flight");
  const ownedIds = all.map((w) => String(w.id));
  if (
    await overlaps(
      d.db,
      "SELECT id FROM privacy_request WHERE exit_subject=$subject OR exit_workspace IN $wids LIMIT 1;",
      { subject, wids: ownedIds.map((id) => new StringRecordId(id)) },
    )
  )
    return hold("privacy_or_retention_review");
  // Never alter memberships in another owner's workspace. An operator can review shared fixtures separately.
  const links = await readRows(
    d.db,
    `SELECT workspace FROM user_workspace_index WHERE subject=$subject OR (subject=NONE AND string::lowercase(email ?? '')=$email) LIMIT 501;`,
    { subject, email: String(s.email).toLowerCase() },
  );
  if (links.length > CAP || links.some((r) => !ownedIds.includes(String(r.workspace))))
    return hold("external_workspace_membership");
  if (
    ownedIds.length &&
    (await overlaps(
      d.db,
      `RETURN IF (INFO FOR DB).tables.quota_lifecycle_intent != NONE {
     (SELECT id FROM quota_lifecycle_intent WHERE workspaces CONTAINSANY $wids AND array::len(array::complement(workspaces ?? [],$wids))>0 LIMIT 1)
   } ELSE { [] };`,
      { wids: ownedIds.map((id) => new StringRecordId(id)) },
    ))
  )
    return hold("shared_quota_lifecycle");
  const accounts = await readRows(
    d.db,
    `SELECT id, account_key FROM billing_account WHERE account_key=$personal OR id IN
    (SELECT VALUE billing_account FROM billing_account_member WHERE subject=$subject) LIMIT 2;`,
    { personal: "personal:" + subject, subject },
  );
  if (accounts.length > 1 || accounts.some((r) => r.account_key !== "personal:" + subject))
    return hold("external_billing_account");
  if (
    await overlaps(d.db, `RETURN IF ${otherBillingEvidence} { [{guard:true}] } ELSE { [] };`, {
      ids: ownedIds.map((id) => new StringRecordId(id)),
      bids: accounts.map((a) => new StringRecordId(String(a.id))),
    })
  )
    return hold("linked_billing_evidence");
  for (const r of accounts) {
    const bid = new StringRecordId(String(r.id));
    for (const q of [
      "SELECT id FROM billing_account_member WHERE billing_account=$bid AND (subject=NONE OR subject!=$subject) LIMIT 1;",
      "SELECT id FROM billing_subscription WHERE quota_claim.billing_account=$bid LIMIT 1;",
      "SELECT id FROM billing_transaction WHERE quota_claim.billing_account=$bid LIMIT 1;",
      "SELECT id FROM paddle_checkout_claim WHERE billing_account=$bid LIMIT 1;",
    ])
      if (await overlaps(d.db, q, { bid, subject })) return hold("billing_evidence_or_shared");
  }
  for (const w of all) {
    const wid = new StringRecordId(String(w.id));
    const members = await readRows(
      d.db,
      `SELECT subject, idp_user_id FROM user_workspace_index WHERE workspace=$wid LIMIT 501;`,
      { wid },
    );
    // Legacy unknown kind is not proof of a virtual user.
    const ws = await d.wsDb(String(w.db_name));
    const dbMembers = await readRows(ws, `SELECT subject FROM user WHERE kind=NONE OR kind!="virtual" LIMIT 501;`);
    if (members.length > CAP || dbMembers.length > CAP) return hold("inventory_limit");
    if (members.some((m) => m.subject && m.idp_user_id && m.subject !== m.idp_user_id))
      return hold("member_identity_mismatch");
    const people = new Set([...members.map((m) => m.subject ?? m.idp_user_id), ...dbMembers.map((m) => m.subject)]);
    for (const member of people) {
      if (typeof member !== "string" || !member) return hold("pending_or_unknown_member");
      if (member === subject) continue;
      const m = await readRows(
        d.db,
        `SELECT subject, email, origin, expires_at, created_at, purge_in_progress FROM test_subject WHERE subject=$member LIMIT 2;`,
        { member },
      );
      const memberDate = age(m[0]?.expires_at, m[0]?.created_at);
      if (!memberDate.at || memberDate.at > d.now.getTime()) return hold("member_not_due_or_unknown");
      if (
        m.length !== 1 ||
        !allowedOrigin(m[0]!.origin) ||
        !QA.test(String(m[0]!.email)) ||
        protectedSubject(d, m[0]!) ||
        m[0]!.purge_in_progress === true ||
        !(await check(member)) ||
        (await overlaps(d.db, `SELECT id FROM workspace WHERE owner_subject=$member AND slug IN $held LIMIT 1;`, {
          member,
          held: d.protectedSlugs ?? [],
        }))
      )
        return hold("protected_or_unverified_member");
    }
  }
  if (evidence) {
    evidence.origin = String(s.origin);
    evidence.email = String(s.email).toLowerCase();
    evidence.ids = ownedIds;
    evidence.names = all.map((w) => String(w.db_name));
    evidence.people = [...idp.keys()];
    evidence.accounts = accounts.map((a) => String(a.id));
  }
  return { ...response, mode: "eligible", reason: "expiry_and_provenance_verified" };
}
/** Operator-only on-demand inventory. No writes, no cleanup locks, no reconciliation or company alerts. */
export async function previewExpiry(d: ExpiryDeps) {
  const source = await readRows(
    d.db,
    `SELECT subject FROM test_subject WHERE string::starts_with(origin ?? '', 'test-kit:') ORDER BY subject LIMIT 501;`,
  );
  const tagged = await readRows(
    d.db,
    `SELECT owner_subject, slug, test_origin, test_expires_at FROM workspace WHERE string::starts_with(test_origin ?? '', 'test-kit:') ORDER BY slug LIMIT 501;`,
  );
  if (source.length > CAP || tagged.length > CAP) throw new Error("expiry_inventory_limit");
  const ids = new Set(
    [...source.map((x) => x.subject), ...tagged.map((x) => x.owner_subject)].filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    ),
  );
  if (ids.size > CAP) throw new Error("expiry_inventory_limit");
  const rows: Candidate[] = [];
  for (const subject of [...ids].sort()) {
    try {
      rows.push(await classify(d, subject));
    } catch {
      rows.push({
        subject: /^[a-z0-9_-]{1,96}$/i.test(subject) ? subject : "[unattributed]",
        workspaces: [],
        at: null,
        basis: "unknown",
        mode: "held",
        reason: "evidence_unavailable",
      });
    }
  }
  // A workspace without any attributable owner is never actionable; report it without ID/email disclosure.
  for (const w of tagged.filter((x) => typeof x.owner_subject !== "string" || !x.owner_subject))
    rows.push({
      subject: "[unattributed]",
      workspaces: [name(w.slug)],
      at: null,
      basis: "unknown",
      mode: "held",
      reason: "owner_provenance_missing",
      markerReview:reviewWorkspaceMarkers([w],[]),workspacesSkipped:1,
    });
  return { asOf: d.now.toISOString(), dryRun: true, protectionSha256: protectionFingerprint(d), rows };
}
