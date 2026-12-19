import type { SessionUser } from "@surreal-ck/shared";
import { DateTime, RecordId } from "surrealdb";
import { dateTimeTimestamp } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { isProtectedFixtureEmail, normalizeProtectedEmails } from "../test-kit/protected-fixtures";
import { findTestSubject, isExpired } from "../test-subjects/store";
import { authorizeWorkspaceBilling, findWorkspaceSubscription, workspacePortalCustomer, type BillingSessionFactory } from "./workspace-billing";
import type { PaddleEnvironment } from "./paddle-api";

const scopedQaMailbox = /^[a-z0-9][a-z0-9._+-]*@qa\.maplayer\.top$/u;

/** Only a registered, non-protected sandbox customer may use a subscription change preview.
 * The browser supplies a workspace slug only: provider IDs, customer and item selection are resolved server-side. */
export async function authorizeSandboxSubscriptionChange(input: {
  environment: PaddleEnvironment | undefined;
  user: SessionUser;
  slug: string;
  getDb: BillingSessionFactory;
  now: Date;
  protectedEmails?: readonly string[];
}) {
  if (input.environment !== "sandbox") throw new HttpError(404, "paddle-change-unavailable", "当前环境未开放变更订阅。");
  const { user, slug, getDb, now } = input;
  const deny = () => new HttpError(403, "paddle-change-forbidden", "当前账号不能变更这个工作区的沙盒订阅。");
  const email = user.email?.trim().toLowerCase();
  if (!email || !scopedQaMailbox.test(email) || user.raw.email_verified !== true) throw deny();
  const { system, workspace, isOwner } = await authorizeWorkspaceBilling(getDb, slug, user.subject);
  if (!isOwner) throw deny();

  const [testSubject, fixture] = await Promise.all([
    findTestSubject({ query: (sql, params) => system.query(sql, params).collect() }, user.subject),
    system.query<[{ test_origin?: string; test_expires_at?: DateTime; owner_subject: string; status: string } | undefined]>(
      "SELECT test_origin, test_expires_at, owner_subject, status FROM ONLY $workspace;", { workspace },
    ).collect().then((result) => result[0]),
  ]);
  if (!testSubject?.origin?.startsWith("test-kit:") || testSubject.origin.length === "test-kit:".length
      || testSubject.subject !== user.subject || testSubject.email?.trim().toLowerCase() !== email
      || isExpired(testSubject, now) || testSubject.purge_in_progress === true
      || isProtectedFixtureEmail(email, normalizeProtectedEmails(input.protectedEmails))
      || fixture?.test_origin !== testSubject.origin || fixture.status !== "active" || fixture.owner_subject !== user.subject
      || dateTimeTimestamp(fixture.test_expires_at) <= now.getTime()) throw deny();

  const subscription = await findWorkspaceSubscription(system, workspace, "sandbox");
  if (!subscription || subscription.status !== "active" || !subscription.latest_event_id
      || !subscription.hosted_price_code || !subscription.hosted_price_id || !Number.isInteger(subscription.seat_quantity)) throw deny();
  const customerId = await workspacePortalCustomer(system, workspace, "sandbox", subscription, user.subject, true);
  if (!customerId) throw deny();
  const source = new RecordId("quota_subscription", ["paddle", "sandbox", subscription.subscription_id]);
  const [claimed] = await system.query<[boolean]>(`
    RETURN $source.status = "active" AND $source.billing_account = $account AND $source.billing_account.status = "active"
      AND $source.provider = "paddle:sandbox" AND $source.provider_customer_id = $customer
      AND array::len(SELECT VALUE id FROM quota_subscription_item
        WHERE subscription = $source AND active_workspace = $workspace AND status = "active"
        AND effective_until > $now AND effective_from <= $now LIMIT 2) = 1;
  `, { source, account: subscription.billing_account, customer: customerId, workspace, now: new DateTime(now) }).collect();
  if (!claimed) throw deny();
  return {
    system, workspace, subId: subscription.subscription_id, customerId, email, latestEventId: subscription.latest_event_id,
    planCode: subscription.hosted_price_code, priceId: subscription.hosted_price_id, seats: subscription.seat_quantity!,
  };
}
