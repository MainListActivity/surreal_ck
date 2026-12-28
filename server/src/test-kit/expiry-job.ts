import { purgeTestKitTrial } from "./purge-trial";
import { StringRecordId } from "surrealdb";
import { testKitInviteKey } from "./provision-state";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import {
  classify,
  previewExpiry,
  readRows,
  otherBillingEvidence,
  type ExpiryDeps,
  type ClaimEvidence,
} from "./expiry-plan";
import { teardownWorkspace, type TestSubjectReaperDeps } from "../test-subjects/reaper";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { needsWorkspaceMarkerReview, reviewWorkspaceMarkers, workspaceMarkerUnverifiedSql, type WorkspaceMarkerReview } from "../test-subjects/workspace-marker-guard";

type Deps = ExpiryDeps & {
  enabled: boolean;
  dropDatabase: TestSubjectReaperDeps["dropDatabase"];
  alert?: typeof deliverCompanyOpsAlert;
};
const TAG = "test-kit-expiry-v1";
const rids = (a: string[]) => a.map((x) => new StringRecordId(x));
const error = () => new Error("expiry_fence_changed");
class ExpiryMarkerReviewError extends Error {
  constructor(readonly count:number,readonly review:WorkspaceMarkerReview){super("workspace_marker_unverified");this.name="ExpiryMarkerReviewError";}
}
async function verified(d: Deps, subject: string, claim?: string) {
  const e: ClaimEvidence = { origin: "", email: "", ids: [], names: [], people: [], accounts: [] };
  const plan = await classify(d, subject, claim, e);
  if (plan.markerReview) throw new ExpiryMarkerReviewError(plan.workspacesSkipped??0,plan.markerReview);
  if (plan.mode !== "eligible") throw error();
  return e;
}
const controls = `
    IF array::len((SELECT id FROM test_subject WHERE subject=$s AND origin=$origin LIMIT 2))!=1 OR $origin=NONE OR string::trim($origin ?? '')=''
      { THROW 'expiry_owner_changed'; };
    LET $owned = (SELECT VALUE id FROM workspace WHERE owner_subject=$s);
    IF array::len(array::difference($owned,$ids)) != 0 OR array::len(array::difference($ids,$owned)) != 0 { THROW 'expiry_workspace_set_changed'; };
    IF array::len((SELECT id FROM workspace WHERE id IN $ids AND
        ((${workspaceMarkerUnverifiedSql}) OR owner_subject!=$s OR status NOT IN ['active','archived'] OR test_expires_at > $now) LIMIT 1))>0
      { THROW 'expiry_workspace_changed'; };
    IF array::len((SELECT id FROM user_workspace_index WHERE
        (workspace IN $ids AND (subject ?? idp_user_id ?? '') NOT IN $people) OR
        ((subject=$s OR (subject=NONE AND string::lowercase(email ?? '')=$email)) AND workspace NOT IN $ids) LIMIT 1))>0
      { THROW 'expiry_membership_changed'; };
    IF array::len((SELECT id FROM platform_operator WHERE subject=$s LIMIT 1))>0 OR
      array::len((SELECT id FROM test_subject_purge_audit WHERE subject=$s AND action='idp_user_preserved' LIMIT 1))>0
      { THROW 'expiry_protection_changed'; };
    IF (INFO FOR DB).tables.quota_lifecycle_intent != NONE {
      IF array::len((SELECT id FROM quota_lifecycle_intent WHERE workspaces CONTAINSANY $ids AND array::len(array::complement(workspaces ?? [],$ids))>0 LIMIT 1))>0
        { THROW 'expiry_shared_lifecycle'; };
    };
    IF array::len((SELECT id FROM privacy_request WHERE exit_subject=$s OR exit_workspace IN $ids LIMIT 1))>0
      { THROW 'expiry_retention_changed'; };
    IF array::len((SELECT id FROM ops_invitation WHERE idempotency_key=$key AND
      (operator_subject!=$actor OR (email!=NONE AND string::lowercase(email)!=$email) OR (idp_user_id!=NONE AND idp_user_id!=$s)
      OR status!="completed" OR test_kit_purged_at!=NONE) LIMIT 1))>0 { THROW 'expiry_invitation_changed'; };
    LET $b = (SELECT VALUE id FROM billing_account WHERE account_key=$personal OR id IN (SELECT VALUE billing_account FROM billing_account_member WHERE subject=$s));
    IF array::len(array::difference($b,$bids)) != 0 OR ${otherBillingEvidence} OR
      array::len((SELECT id FROM billing_account_member WHERE billing_account IN $bids AND (subject=NONE OR subject!=$s) LIMIT 1))>0 OR
      array::len((SELECT id FROM billing_transaction WHERE quota_claim.billing_account IN $bids LIMIT 1))>0 OR
      array::len((SELECT id FROM billing_subscription WHERE quota_claim.billing_account IN $bids LIMIT 1))>0 OR
      array::len((SELECT id FROM paddle_checkout_claim WHERE billing_account IN $bids LIMIT 1))>0
      { THROW 'expiry_billing_changed'; };`;
function bindings(d: Deps, e: ClaimEvidence, subject: string, claim: string) {
  return {
    s: subject,
    claim,
    origin: e.origin,
    email: e.email,
    ids: rids(e.ids),
    people: e.people,
    key: testKitInviteKey(e.email),
    actor: e.origin.slice("test-kit:".length),
    bids: rids(e.accounts),
    personal: "personal:" + subject,
    now: d.now,
    legacy: new Date(d.now.getTime() - 7 * 86400000),
  };
}
async function expire(d: Deps, subject: string, existing?: string) {
  let e = await verified(d, subject, existing);
  const c = existing ?? crypto.randomUUID(),
    b = bindings(d, e, subject, c);
  // Claim against both a concurrent renewal and a manual purge; archive all checked workspaces in
  // the same transaction. Normal invite/add-member routes require an active workspace.
  await d.db.query(
    `BEGIN; ${controls}
    LET $claimed=(UPDATE test_subject SET purge_in_progress=true, expiry_claim=$claim
      WHERE subject=$s AND origin=$origin AND (purge_in_progress!=true OR expiry_claim=$claim)
        AND ((expires_at!=NONE AND expires_at <= $now) OR (expires_at=NONE AND created_at!=NONE AND created_at<=$legacy)));
    IF array::len($claimed)!=1 { THROW 'expiry_claim_lost'; };
    UPDATE workspace SET status='archived'
      WHERE id IN $ids AND owner_subject=$s AND test_origin=$origin;
    COMMIT;`,
    b,
  );
  e = await verified(d, subject, c);
  // Dedicated IdP CAS; never generic user.write, no "already gone" shortcut.
  if (!(await d.idp(subject, true))) throw new Error("expiry_idp_not_disabled");
  for (let i = 0; i < e.ids.length; i++) {
    const wid = e.ids[i]!,
      dbName = e.names[i]!;
    const again = await verified(d, subject, c);
    if (!again.ids.includes(wid)) throw error();
    await teardownWorkspace(
      {
        systemDb: d.db,
        dropDatabase: async (target) => {
          // Last scope/identity check after the access gates close and just before DROP.
          const current = await verified(d, subject, c);
          if (target !== dbName || !current.ids.includes(wid) || current.names[current.ids.indexOf(wid)] !== target)
            throw error();
          await d.dropDatabase(target);
        },
      },
      new StringRecordId(wid),
      dbName,
      undefined,
      "test-expiry",
    );
  }
  const last = await verified(d, subject, c);
  if (last.ids.length) throw error();
  // No broad purgeTestSubject call: it can adopt extra workspaces, delete unrelated member
  // indexes and silently skip IdP failure. This narrow transaction handles only the verified inventory.
  await d.db.query(
    `BEGIN; ${controls}
    IF array::len((SELECT id FROM test_subject WHERE subject=$s AND origin=$origin AND expiry_claim=$claim AND purge_in_progress=true))!=1
      { THROW 'expiry_claim_lost'; };
    LET $trialSubject = $s;
    ${purgeTestKitTrial}
    DELETE quota_subscription_item WHERE subscription IN (SELECT VALUE id FROM quota_subscription WHERE billing_account IN $bids);
    DELETE quota_subscription WHERE billing_account IN $bids;
    DELETE billing_account_member WHERE billing_account IN $bids AND subject=$s;
    DELETE billing_account WHERE id IN $bids AND account_key=$personal;
    UPDATE ops_invitation SET test_kit_purged_at=time::now(),test_kit_member_cleanup_at=time::now()
      WHERE idempotency_key=$key AND operator_subject=$actor AND (idp_user_id=$s OR idp_user_id=NONE)
        AND (string::lowercase(email ?? '')=$email OR email=NONE) AND status='completed';
    DELETE test_subject WHERE subject=$s AND origin=$origin AND expiry_claim=$claim;
    COMMIT;`,
    bindings(d, last, subject, c),
  );
}
/** At most one bounded sweep per UTC day, including overlapping blue/green origin processes.
 * Off returns before *any* DB/IdP call. Read-only preview invokes neither this function nor the alert path. */
export async function runDailyTestKitExpiry(d: Deps) {
  if (!d.enabled) return { state: "off" as const };
  const day = d.now.toISOString().slice(0, 10);
  let failed = 0,
    processed = 0;
  const markerReview: WorkspaceMarkerReview = { missingTestMarkerCount:0, unregisteredOwnerCount:0, unverifiableOriginCount:0 };
  let markerWorkspacesSkipped = 0;
  const recordMarkerReview=(count:number,review:WorkspaceMarkerReview)=>{
    markerReview.missingTestMarkerCount+=review.missingTestMarkerCount;
    markerReview.unregisteredOwnerCount+=review.unregisteredOwnerCount;
    markerReview.unverifiableOriginCount+=review.unverifiableOriginCount;
    markerWorkspacesSkipped+=count;
  };
  try {
    const unfinished = await readRows(
      d.db,
      "SELECT id, started_at FROM test_kit_expiry_day WHERE completed_at=NONE AND started_at<$threshold ORDER BY started_at DESC LIMIT 1;",
      { threshold: new Date(d.now.getTime() - 2 * 3600000) },
    );
    if (unfinished.length)
      await (d.alert ?? deliverCompanyOpsAlert)({
        key: `${TAG}:stalled:${day}`,
        severity: "warning",
        title: "先前测试物料到期清理没有完成回执，请查看只读清单",
        detail: { count: 1, kind: "processing" },
      });
    const got = await retryAtomicConflict(() =>
      readRows(
        d.db,
        `INSERT IGNORE INTO test_kit_expiry_day {id:type::record('test_kit_expiry_day',$day), started_at:$now} RETURN AFTER;`,
        { day, now: d.now },
      ),
    );
    if (!got.length) return { state: "already_ran" as const };
    const preview = await previewExpiry(d);
    const resumes = await readRows(
      d.db,
      `SELECT subject, expiry_claim FROM test_subject WHERE expiry_claim!=NONE AND purge_in_progress=true LIMIT 501;`,
    );
    if (resumes.length > 500) throw error();
    const prior = new Map(resumes.map((r) => [String(r.subject), String(r.expiry_claim)]));
    for (const r of preview.rows) {
      if(r.markerReview){
        recordMarkerReview(r.workspacesSkipped??0,r.markerReview);
        // Even old interrupted claims with incomplete markers remain held. No archive,
        // identity-provider mutation or subsequent physical deletion is attempted.
        continue;
      }
      if (r.reason === "evidence_unavailable") {
        failed++;
        continue;
      }
      if (r.mode !== "eligible" && !prior.has(r.subject)) continue;
      try {
        await expire(d, r.subject, prior.get(r.subject));
        processed++;
      } catch(cause) {
        failed++;
        if(cause instanceof ExpiryMarkerReviewError) recordMarkerReview(cause.count,cause.review);
        else {
          // A transaction fence can notice a changed marker first. Re-read only this
          // previously selected owner's metadata, never compensate or add a marker.
          try {
            const args={subject:r.subject};
            const owned=await readRows(d.db,"SELECT test_origin,test_expires_at FROM workspace WHERE owner_subject=$subject LIMIT 501;",args);
            const owners=await readRows(d.db,"SELECT origin FROM test_subject WHERE subject=$subject LIMIT 2;",args);
            const review=reviewWorkspaceMarkers(owned,owners);
            if(owned.length<=500&&needsWorkspaceMarkerReview(review))recordMarkerReview(owned.length,review);
          }catch{/* Unknown evidence remains an incomplete failure, not a count or a success. */}
        }
      }
    }
    await d.db.query(
      "UPDATE type::record('test_kit_expiry_day',$day) SET completed_at=time::now(), processed=$processed, failed=$failed;",
      { day, processed, failed },
    );
  } catch {
    failed++;
  }
  if (failed)
    await (d.alert ?? deliverCompanyOpsAlert)({
      key: `${TAG}:${day}`,
      severity: "warning",
      title: "测试物料自动到期清理未完成，请审核只读清单",
      detail: { count: failed, kind: "processing" },
    });
  if(markerWorkspacesSkipped) console.info("[test-kit-expiry] workspace marker review",{markerWorkspacesSkipped,...markerReview});
  return { state: "finished" as const, processed, failed, ...(markerWorkspacesSkipped?{markerWorkspacesSkipped,markerReview}:{}) };
}
