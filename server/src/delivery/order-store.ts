import { createHash, randomBytes, randomUUID } from "node:crypto";
import { billingLegalSet } from "@surreal-ck/shared/billing-region";
import {
  DELIVERY_CREDENTIAL_TTL_MS, DELIVERY_LEASE_MS, deliveryLicensePayment, executionStage, terminalDeliveryState,
  type CheckpointResult, type DeliveryLease, type DeliveryLicensePayment, type DeliveryLicenseRenewal,
  type DeliveryLicenseRenewalRef, type DeliveryOrderView, type DeliveryState, type ExecutionStage,
} from "@surreal-ck/shared/delivery-order";
import { pullUpgradeLease, upgradeLease, type DeliveryUpgrade, type PullUpgradeOffer, type PullUpgradeReport, type UpgradeLease, type UpgradeOffer, type UpgradeReport,
  type upgradeBooking, type upgradeConfirmation, type upgradeRecoveryConfirmation,
} from "@surreal-ck/shared/delivery-upgrade";
import type { PullAgentCheck, PullAgentRegistration, PullAgentStatus, pullAgentPulse } from "@surreal-ck/shared/delivery-pull-agent";
import { DateTime, type RecordId, type SurrealSession } from "surrealdb";
import type { z } from "zod";
import { deliveryOrderRecord } from "../billing/paddle-delivery-payment";
import { deliveryLicenseRenewalRecord } from "../billing/paddle-license-renewal";
import type { PaddleEnvironment } from "../billing/paddle-store";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";

type Cloud = NonNullable<DeliveryOrderView["cloud"]>;
type Terms = DeliveryOrderView["terms"];
type Consent = NonNullable<DeliveryOrderView["consent"]>;
type Failure = NonNullable<DeliveryOrderView["failure"]>;
type AuditAction = "claimed" | "configured" | "credentials_received" | "leased" | "plan" | "consent"
  | "progress" | "advance" | "failed" | "retry" | "rollback"
  | "upgrade_offered" | "upgrade_booked" | "upgrade_confirmed" | "upgrade_recovery_confirmed" | "pull_agent_enabled" | "pull_agent_disabled";
type Audit = {
  at: DateTime; action: AuditAction; state: DeliveryState; checkpoint: number; code?: Failure;
  permissions?: DeliveryOrderView["permissions"];
};
type Order = {
  id: RecordId;
  provider_order_id: string;
  plan_code: string;
  paddle_customer_id?: string;
  account?: string;
  billing_country?: string;
  legal_set?: DeliveryOrderView["legalSet"];
  payment_status: DeliveryOrderView["paymentStatus"];
  state: DeliveryState;
  revision: number;
  cloud?: Cloud;
  credential_id?: string;
  credentials_deadline?: DateTime;
  credentials_received_at?: DateTime;
  upload_token_hash?: string;
  upload_until?: DateTime;
  plan?: DeliveryOrderView["plan"];
  plan_hash?: string;
  terms_version?: string;
  terms_hash?: string;
  consent_at?: DateTime;
  lease_id?: string;
  lease_until?: DateTime;
  checkpoint: number;
  failed_from?: ExecutionStage;
  failure?: Failure;
  audit: Audit[];
  created_resources: DeliveryLease["resources"];
  updated_at: DateTime;
  completed_at?: DateTime;
  upgrade?: DeliveryUpgrade;
  upgrade_starts_at?: DateTime;
  upgrade_ends_at?: DateTime;
  upgrade_lease_id?: string;
  upgrade_lease_until?: DateTime;
  pull_agent_token_hash?: string;
  pull_agent_poll_token_hash?: string;
  pull_agent_heartbeat_at?: DateTime;
  pull_agent_last_pull?: PullAgentStatus["lastPull"];
  pull_agent_last_receipt?: PullAgentStatus["lastReceipt"];
};
type LicensePaymentRow = Pick<Order, "provider_order_id" | "paddle_customer_id"> & { paid_at: DateTime };

const nextStage: Record<ExecutionStage, DeliveryState> = {
  provisioning: "deploying",
  deploying: "handover",
  handover: "completed",
  rolling_back: "rolled_back",
};

const resetCredentials = {
  credential_id: undefined, upload_token_hash: undefined, upload_until: undefined,
  credentials_deadline: undefined, credentials_received_at: undefined, failure: undefined,
  plan: undefined, plan_hash: undefined,
};
const paid = 'payment_status = "paid" AND !fn::delivery_payment_reversed(environment, provider_order_id)';
const upgradeUnleased = "(upgrade_lease_until = NONE OR upgrade_lease_until <= time::now())";
const upgradeInWindow = "upgrade_starts_at <= time::now() AND upgrade_ends_at > time::now()";
const upgradeExpired = "upgrade_ends_at <= time::now()";
const upgradeCanRun = `(${paid} AND ${upgradeInWindow} AND upgrade.state IN ["scheduled", "upgrading"])`;
const upgradeCanClose = `((${upgradeExpired} OR !(${paid})) AND upgrade.state IN ["awaiting_access", "scheduled", "upgrading"])`;
const upgradeTransport = `(($agent = NONE AND upgrade.transport = NONE)
  OR ($agent != NONE AND upgrade.transport = "pull" AND pull_agent_token_hash = $agent))`;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function future(value: DateTime | undefined): boolean {
  return Boolean(value && value.toDate().getTime() > Date.now());
}

function storedConsent(order: Order): Consent | undefined {
  if (!order.consent_at || !order.plan_hash || !order.terms_version || !order.terms_hash) return;
  return { at: order.consent_at.toISOString(), planHash: order.plan_hash, termsVersion: order.terms_version, termsHash: order.terms_hash };
}

function sameConsent(left: Consent | undefined, right: Omit<Consent, "at">): boolean {
  return left?.planHash === right.planHash && left.termsVersion === right.termsVersion && left.termsHash === right.termsHash;
}

export class DeliveryOrderStore {
  constructor(
    private readonly environment: PaddleEnvironment,
    private readonly getDb: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
    private readonly leaseMs = DELIVERY_LEASE_MS,
  ) {}

  async get(id: string): Promise<Order | undefined> {
    const db = await this.getDb();
    const [order] = await db.query<[Order | undefined]>(
      "SELECT * FROM ONLY $id; /* redact */", { id: deliveryOrderRecord(this.environment, id) },
    ).collect();
    return order;
  }

  async hasActiveLease(): Promise<boolean> {
    const db = await this.getDb();
    const [leases] = await db.query<[RecordId[]]>(`
      SELECT VALUE id FROM delivery_order WHERE environment = $environment
        AND (lease_until > time::now() OR upgrade_lease_until > time::now())
      LIMIT 1 TIMEOUT 5s; /* redact */
    `, { environment: this.environment }).collect();
    return leases.length > 0;
  }

  async licensePayment(id: string, renewal?: DeliveryLicenseRenewalRef): Promise<DeliveryLicensePayment | undefined> {
    const db = await this.getDb();
    const [order] = await db.query<[LicensePaymentRow | undefined]>(`
      SELECT provider_order_id, paddle_customer_id, paid_at FROM ONLY $id
        WHERE payment_status = "paid" AND !fn::delivery_payment_reversed(environment, provider_order_id)
        AND ($renewal = NONE OR (
          active_license_renewal = $renewal AND $renewal.order = id AND $renewal.status = "pending"
          AND $renewal.updates_until = $updatesUntil AND $renewal.reversed_at = NONE
          AND !fn::delivery_payment_reversed(environment, $renewal.transaction_id)
        )); /* redact */
    `, {
      id: deliveryOrderRecord(this.environment, id),
      renewal: renewal && deliveryLicenseRenewalRecord(this.environment, renewal.transactionId),
      updatesUntil: renewal?.updatesUntil,
    }).collect();
    if (!order) return;
    return deliveryLicensePayment.safeParse({
      orderId: order.provider_order_id,
      environment: this.environment,
      licensee: order.paddle_customer_id,
      paidAt: order.paid_at.toISOString(),
    }).data;
  }

  async claimLicenseRenewal(): Promise<DeliveryLicenseRenewal | undefined> {
    const db = await this.getDb();
    const [renewal] = await db.query<[DeliveryLicenseRenewal | undefined]>(
      "RETURN fn::claim_delivery_license_renewal($environment); /* redact */",
      { environment: this.environment },
    ).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return renewal;
  }

  async finishLicenseRenewal({ transactionId, updatesUntil, signed }: DeliveryLicenseRenewalRef & { signed: boolean }) {
    const db = await this.getDb();
    const [finished] = await db.query<[boolean]>(
      "RETURN fn::finish_delivery_license_renewal($id, $updatesUntil, $signed); /* redact */",
      { id: deliveryLicenseRenewalRecord(this.environment, transactionId), updatesUntil, signed },
    ).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return finished;
  }

  view(order: Order, terms: Terms): DeliveryOrderView {
    if (!order.billing_country || !order.legal_set) throw new Error("交付订单缺少已核验账单地域");
    const expired = Boolean(order.credentials_deadline && !order.consent_at && !future(order.credentials_deadline));
    return {
      id: order.provider_order_id, state: order.state, paymentStatus: order.payment_status,
      billingCountry: order.billing_country, legalSet: order.legal_set, cloud: order.cloud,
      preflightPending: Boolean(order.state === "credentials_pending" && order.credentials_received_at && !expired),
      credentialsExpired: expired,
      credentialsDeadline: order.credentials_deadline?.toISOString(),
      plan: order.plan, planHash: order.plan_hash, consent: storedConsent(order),
      terms, failure: order.failure,
      permissions: order.state === "preflight_failed"
        ? order.audit.slice().reverse().find(entry => entry.state === "preflight_failed" && entry.action === "failed")?.permissions
        : undefined,
      canRecover: order.payment_status === "paid" && order.state === "failed",
      upgrade: order.upgrade,
      pullAgent: order.state === "completed" ? {
        enabled: Boolean(order.pull_agent_token_hash),
        heartbeatAt: order.pull_agent_heartbeat_at?.toISOString(),
        lastPull: order.pull_agent_last_pull,
        lastReceipt: order.pull_agent_last_receipt,
      } : undefined,
    };
  }

  private async change(order: Order, patch: Partial<Order>, action?: AuditAction, guard?:
    "unleased" | "active-lease" | "active-ticket" | "unexpired" | "preflight-lease" | "upgrade-window-open" | "revoke-pull-agent",
    permissions?: DeliveryOrderView["permissions"],
  ): Promise<Order | undefined> {
    const now = new DateTime(new Date());
    const audit = action ? [...order.audit, {
      at: now, action, state: patch.state ?? order.state, checkpoint: patch.checkpoint ?? order.checkpoint,
      ...(patch.failure ? { code: patch.failure } : {}),
      ...(permissions ? { permissions } : {}),
    }] : order.audit;
    const conditions = {
      unleased: "(lease_until = NONE OR lease_until <= time::now())",
      "active-lease": "lease_until > time::now()",
      "active-ticket": "upload_until > time::now()",
      unexpired: "credentials_deadline > time::now()",
      "preflight-lease": "lease_until > time::now() AND credentials_deadline > time::now()",
      "upgrade-window-open": "upgrade_ends_at > time::now()",
      "revoke-pull-agent": "state = \"completed\" AND account = $account",
    };
    const db = await this.getDb();
    const [rows] = await db.query<[Order[]]>(`
      UPDATE $id MERGE $patch WHERE revision = $revision ${guard === "revoke-pull-agent" ? "" : `AND ${paid}`}
        ${guard ? `AND ${conditions[guard]}` : ""} RETURN AFTER; /* redact */
    `, {
      id: order.id,
      account: order.account,
      revision: order.revision,
      patch: { ...patch, revision: order.revision + 1, audit, updated_at: now },
    }).retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return rows[0];
  }

  async readForAccount(id: string, account: string): Promise<Order | undefined> {
    const order = await this.get(id);
    return order?.account === account ? order : undefined;
  }

  async bind(order: Order, account: string, country: string) {
    if (order.payment_status !== "paid") return;
    if (order.account === account) return order;
    if (order.account || order.state !== "paid") return;
    const updated = await this.change(order, { account, billing_country: country, legal_set: billingLegalSet(country) }, "claimed");
    if (updated) return updated;
    const current = await this.readForAccount(order.provider_order_id, account);
    return current?.payment_status === "paid" ? current : undefined;
  }

  async configure(order: Order, cloud: Cloud) {
    if (order.consent_at || !["paid", "credentials_pending", "preflight_failed", "plan_ready"].includes(order.state)) return;
    return this.change(order, { ...resetCredentials, cloud, state: "credentials_pending" }, "configured", "unleased");
  }

  async issueUpload(order: Order) {
    if (order.state !== "credentials_pending" || !order.cloud
      || (order.credentials_received_at && future(order.credentials_deadline))) return;
    const credentialId = randomUUID();
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    const updated = await this.change(order, {
      ...resetCredentials, credential_id: credentialId, upload_token_hash: hash(token),
      upload_until: new DateTime(new Date(now + 10 * 60_000)),
      credentials_deadline: new DateTime(new Date(now + DELIVERY_CREDENTIAL_TTL_MS)),
    }, undefined, "unleased");
    return updated && { credentialId, token };
  }

  private async authorizedUpload(id: string, credentialId: string, token: string) {
    const order = await this.get(id);
    if (order?.state !== "credentials_pending" || order.payment_status !== "paid" || order.credential_id !== credentialId
      || order.credentials_received_at || order.upload_token_hash !== hash(token)
      || !future(order.upload_until) || !future(order.credentials_deadline) || !order.credentials_deadline) return;
    return { order, deadline: order.credentials_deadline.toDate().getTime() };
  }

  async authorizeUpload(id: string, credentialId: string, token: string) {
    const entry = await this.authorizedUpload(id, credentialId, token);
    return entry && { deadline: entry.deadline };
  }

  async acceptUpload(id: string, credentialId: string, token: string): Promise<boolean> {
    const entry = await this.authorizedUpload(id, credentialId, token);
    if (!entry) return false;
    return Boolean(await this.change(entry.order, { credentials_received_at: new DateTime(new Date()) }, "credentials_received", "active-ticket"));
  }

  async retainCredential(id: string, credentialId: string): Promise<boolean> {
    const order = await this.get(id);
    return Boolean(order && order.credential_id === credentialId && order.payment_status === "paid"
      && !terminalDeliveryState(order.state) && order.state !== "preflight_failed"
      && (order.consent_at || future(order.credentials_deadline))
      && (order.credentials_received_at || future(order.upload_until)));
  }

  async confirm(order: Order, input: Omit<Consent, "at">, terms: Terms) {
    if (sameConsent(storedConsent(order), input)) return order;
    if (order.state !== "plan_ready" || !order.plan_hash || !order.plan || !order.credentials_received_at
      || order.plan_hash !== input.planHash || terms.version !== input.termsVersion || terms.hash !== input.termsHash) return;
    return this.change(order, {
      consent_at: new DateTime(new Date()), terms_version: terms.version, terms_hash: terms.hash, state: "consent_given",
    }, "consent", "unexpired");
  }

  async recover(order: Order, mode: "retry" | "rollback") {
    if (order.state !== "failed" || !order.failed_from || !storedConsent(order)) return;
    if (mode === "retry" || order.failed_from === "rolling_back") {
      return this.change(order, { state: order.failed_from, failed_from: undefined, failure: undefined }, "retry", "unleased");
    }
    return this.change(order, {
      state: "rolling_back", failed_from: undefined, failure: undefined, checkpoint: 0,
    }, "rollback", "unleased");
  }

  async configurePullAgent(order: Order, registration: PullAgentRegistration | undefined) {
    if (order.state !== "completed") return;
    if (order.pull_agent_token_hash === registration?.fingerprint && order.pull_agent_poll_token_hash === registration?.pollFingerprint) return order;
    return this.change(order, {
      pull_agent_token_hash: registration?.fingerprint,
      pull_agent_poll_token_hash: registration?.pollFingerprint,
      pull_agent_heartbeat_at: undefined,
    }, registration ? "pull_agent_enabled" : "pull_agent_disabled", registration ? undefined : "revoke-pull-agent");
  }

  async pulsePullAgent(id: string, agent: string, check?: PullAgentCheck): Promise<z.infer<typeof pullAgentPulse> | undefined> {
    const db = await this.getDb();
    const [rows] = await db.query<[Order[]]>(`
      UPDATE $id SET pull_agent_heartbeat_at = time::now(),
        pull_agent_last_pull = (IF $check != NONE AND upgrade.transport = "pull"
          AND upgrade.id = $check.id AND upgrade.manifest = $check.manifest { $check } ELSE { pull_agent_last_pull })
      WHERE state = "completed" AND ${paid} AND pull_agent_poll_token_hash = $agent RETURN AFTER; /* redact */
    `, { id: deliveryOrderRecord(this.environment, id), agent, check: check && { ...check, at: new Date().toISOString() } })
      .retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    const order = rows[0];
    if (!order) return;
    const upgrade = order.upgrade;
    if (!upgrade || !("transport" in upgrade) || !["offered", "scheduled", "upgrading"].includes(upgrade.state)) return { ready: false };
    const ready = upgrade.state !== "offered" && !future(order.upgrade_lease_until)
      && !!upgrade.window && Date.parse(upgrade.window.startsAt) <= Date.now();
    const { id: upgradeId, release, manifest, appDomain, transport, archives } = upgrade;
    return { offer: { id: upgradeId, release, manifest, appDomain, transport, archives }, ready };
  }

  async offerUpgrade(id: string, offer: UpgradeOffer | PullUpgradeOffer) {
    const order = await this.get(id);
    if (!order || order.state !== "completed" || !order.account || order.payment_status !== "paid") return;
    const current = order.upgrade;
    if (current?.id === offer.id) return current;
    if (current) {
      const expiredPull = "transport" in current && current.state === "scheduled" && current.window
        && Date.parse(current.window.endsAt) <= Date.now() && !future(order.upgrade_lease_until);
      if (!expiredPull && !["upgraded", "rolled_back", "refused", "expired", "recovery_confirmed"].includes(current.state)) return;
      if (current.window && Date.parse(current.window.endsAt) > Date.now()
        && ("transport" in current) !== ("transport" in offer)) return;
    }
    if (current?.state === "upgraded" && current.manifest === offer.manifest) return;
    return (await this.change(order, {
      upgrade: { ...offer, state: "offered" }, upgrade_starts_at: undefined, upgrade_ends_at: undefined,
    }, "upgrade_offered"))?.upgrade;
  }

  async bookUpgrade(order: Order, input: z.infer<typeof upgradeBooking>) {
    const upgrade = order.upgrade;
    if (order.state !== "completed" || upgrade?.state !== "offered" || upgrade.id !== input.id
      || upgrade.manifest !== input.manifest || Date.parse(input.window.startsAt) <= Date.now()) return;
    const pull = "transport" in upgrade;
    if (pull && !order.pull_agent_token_hash) return;
    return this.change(order, {
      upgrade: { ...upgrade, state: pull ? "scheduled" : "awaiting_access", window: input.window,
        ...(pull ? { accessConfirmedAt: new Date().toISOString() } : {}) },
      upgrade_starts_at: new DateTime(new Date(input.window.startsAt)), upgrade_ends_at: new DateTime(new Date(input.window.endsAt)),
    }, "upgrade_booked");
  }

  async confirmUpgrade(order: Order, input: z.infer<typeof upgradeConfirmation>) {
    const upgrade = order.upgrade;
    if (order.state !== "completed" || upgrade?.id !== input.id || "transport" in upgrade || upgrade.window?.startsAt !== input.window.startsAt
      || upgrade.window.endsAt !== input.window.endsAt) return;
    if (upgrade.state === "scheduled" && order.payment_status === "paid") return order;
    if (upgrade.state !== "awaiting_access") return;
    return this.change(order, {
      upgrade: { ...upgrade, state: "scheduled", accessConfirmedAt: new Date().toISOString() },
    }, "upgrade_confirmed", "upgrade-window-open");
  }

  async claimUpgrade(orderId?: string) {
    const lease = await this.claimMaintenance(orderId);
    return lease && upgradeLease.parse(lease);
  }

  async claimPullUpgrade(id: string, agent: string) {
    const lease = await this.claimMaintenance(id, agent);
    return lease && pullUpgradeLease.parse(lease);
  }

  private async claimMaintenance(orderId: string | undefined, agent?: string): Promise<
    (Omit<UpgradeLease, "offer"> & { offer: UpgradeOffer | PullUpgradeOffer }) | undefined
  > {
    const db = await this.getDb();
    const [orders] = await db.query<[(Order & { execute: boolean })[]]>(`
      SELECT *, (${upgradeCanRun}) AS execute FROM delivery_order WHERE environment = $environment AND ($id = NONE OR id = $id)
        AND state = "completed" AND ${upgradeTransport} AND ${upgradeUnleased} AND (${upgradeCanRun} OR ${upgradeCanClose})
      ORDER BY upgrade_ends_at LIMIT 1; /* redact */
    `, { environment: this.environment, id: orderId && deliveryOrderRecord(this.environment, orderId), agent }).collect();
    const order = orders[0];
    const upgrade = order?.upgrade;
    if (!order || !upgrade?.window) return;
    const leaseId = randomUUID();
    const { id, release, manifest, appDomain, window } = upgrade;
    const details = { id, release, manifest, appDomain };
    const offer = "transport" in upgrade
      ? { ...details, transport: upgrade.transport, archives: upgrade.archives }
      : { ...details, access: upgrade.access };
    const [rows] = await db.query<[unknown[]]>(`
      UPDATE $id SET upgrade_lease_id = $lease, upgrade_lease_until = $until, revision += 1,
        upgrade.state = $state
      WHERE revision = $revision AND ${upgradeTransport} AND ${upgradeUnleased} AND (${order.execute ? upgradeCanRun : upgradeCanClose})
      RETURN VALUE id; /* redact */
    `, { id: order.id, revision: order.revision, lease: leaseId, agent, until: new DateTime(new Date(Date.now() + this.leaseMs)),
      state: order.execute ? "upgrading" : upgrade.state })
      .retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    if (!rows.length) return;
    return { orderId: order.provider_order_id, leaseId, offer,
      window, execute: order.execute, confirmed: Boolean(upgrade.accessConfirmedAt) };
  }

  async renewUpgrade(id: string, leaseId: string, execute: boolean, agent?: string): Promise<boolean> {
    const db = await this.getDb();
    const [rows] = await db.query<[unknown[]]>(`
      UPDATE $id SET upgrade_lease_until = $until
      WHERE upgrade_lease_id = $leaseId AND upgrade_lease_until > time::now() AND ${upgradeTransport} AND
        (!$execute OR ${upgradeCanRun})
      RETURN VALUE id; /* redact */
    `, { id: deliveryOrderRecord(this.environment, id), leaseId, execute, agent, until: new DateTime(new Date(Date.now() + this.leaseMs)) })
      .retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return rows.length > 0;
  }

  async finishUpgrade(id: string, leaseId: string, upgradeId: string, report: UpgradeReport | PullUpgradeReport, agent?: string): Promise<boolean> {
    const db = await this.getDb();
    const [rows] = await db.query<[unknown[]]>(`
      UPDATE $id SET upgrade.state = $report.status, upgrade.report = $report,
        pull_agent_last_receipt = (IF $agent != NONE { { id: $upgradeId, manifest: upgrade.manifest, report: $report } } ELSE { pull_agent_last_receipt }),
        upgrade_lease_id = NONE, upgrade_lease_until = NONE, revision += 1, updated_at = time::now()
      WHERE upgrade.id = $upgradeId AND upgrade_lease_id = $leaseId AND upgrade_lease_until > time::now() AND ${upgradeTransport}
      RETURN VALUE id; /* redact */
    `, { id: deliveryOrderRecord(this.environment, id), leaseId, upgradeId, report, agent })
      .retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return rows.length > 0;
  }

  async confirmUpgradeRecovery(id: string, input: z.infer<typeof upgradeRecoveryConfirmation>) {
    const order = await this.get(id);
    const upgrade = order?.upgrade;
    if (!order || upgrade?.id !== input.id || upgrade.state !== "manual_confirmation"
      || upgrade.report?.backup?.digest !== input.backupDigest) return;
    return (await this.change(order, { upgrade: { ...upgrade, state: "recovery_confirmed" } }, "upgrade_recovery_confirmed"))?.upgrade;
  }

  async claim(preflightOnly: boolean, orderId?: string): Promise<DeliveryLease | undefined> {
    const db = await this.getDb();
    const [candidates] = await db.query<[Order[]]>(`
      SELECT * FROM delivery_order WHERE environment = $environment AND payment_status = "paid"
        AND ($id = NONE OR id = $id)
        AND (lease_until = NONE OR lease_until <= time::now())
        AND credential_id != NONE AND credentials_received_at != NONE
        AND (
          (state = "credentials_pending" AND credentials_deadline > time::now())
          OR (!$preflightOnly AND state IN ["consent_given", "provisioning", "deploying", "handover", "rolling_back"]
            AND consent_at != NONE AND terms_hash != NONE AND terms_version != NONE AND plan_hash != NONE)
        )
        AND !fn::delivery_payment_reversed(environment, provider_order_id)
      ORDER BY updated_at LIMIT 1; /* redact */
    `, { environment: this.environment, preflightOnly, id: orderId && deliveryOrderRecord(this.environment, orderId) }).collect();
    const order = candidates[0];
    if (!order?.cloud || !order.credential_id) return;
    const stage = order.state === "credentials_pending" ? "preflight" : order.state === "consent_given" ? "provisioning" : executionStage.safeParse(order.state).data;
    if (!stage) return;
    const consent = storedConsent(order);
    if (stage !== "preflight" && (!consent || !order.plan)) return;
    const leaseId = randomUUID();
    const claimed = await this.change(order, {
      lease_id: leaseId, lease_until: new DateTime(new Date(Date.now() + this.leaseMs)),
      state: stage === "provisioning" ? "provisioning" : order.state,
    }, "leased", "unleased");
    return claimed && {
      orderId: order.provider_order_id, leaseId, stage, checkpoint: order.checkpoint, credentialId: order.credential_id,
      cloud: order.cloud, plan: order.plan, consent, resources: order.created_resources,
    };
  }

  async renew(id: string, leaseId: string): Promise<boolean> {
    const db = await this.getDb();
    const [updated] = await db.query<[unknown[]]>(`
      UPDATE $id SET lease_until = $until WHERE lease_id = $leaseId AND lease_until > time::now()
        AND payment_status = "paid" AND !fn::delivery_payment_reversed(environment, provider_order_id)
        AND (consent_at != NONE OR credentials_deadline > time::now()) RETURN VALUE id; /* redact */
    `, { id: deliveryOrderRecord(this.environment, id), leaseId, until: new DateTime(new Date(Date.now() + this.leaseMs)) })
      .retry({ attempts: 4, retryDelay: 20, retryable: isAtomicConflict }).collect();
    return updated.length > 0;
  }

  async checkpoint(id: string, leaseId: string, result: CheckpointResult): Promise<DeliveryState | undefined> {
    return retryAtomicConflict(async () => {
      const order = await this.get(id);
      if (order?.lease_id !== leaseId || !future(order.lease_until)) return;
      const finishedLease = { lease_id: undefined, lease_until: undefined };
      if (order.state === "credentials_pending") {
        if (result.kind === "plan") {
          const planHash = hash(JSON.stringify({ cloud: order.cloud, credentialId: order.credential_id, plan: result.plan }));
          return (await this.change(order, {
            ...finishedLease, plan: result.plan, plan_hash: planHash, state: "plan_ready",
          }, "plan", "preflight-lease"))?.state;
        }
        if (result.kind === "failed") {
          return (await this.change(order, {
            ...finishedLease, state: "preflight_failed", failure: result.code,
          }, "failed", "preflight-lease", result.permissions))?.state;
        }
        return;
      }

      const { data: stage } = executionStage.safeParse(order.state);
      if (!stage || !storedConsent(order) || result.kind === "plan") return;
      if (result.kind === "failed") {
        return (await this.change(order, {
          ...finishedLease, state: "failed", failed_from: stage, failure: result.code,
        }, "failed", "active-lease"))?.state;
      }
      const resources = [...new Map([...order.created_resources, ...result.resources ?? []]
        .map((resource) => [`${resource.kind}:${resource.id}`, resource])).values()];
      const state = result.kind === "advance" ? nextStage[stage] : stage;
      return (await this.change(order, {
        ...finishedLease, state, created_resources: resources,
        checkpoint: result.kind === "progress" ? order.checkpoint + 1 : 0,
        ...(terminalDeliveryState(state) ? { completed_at: new DateTime(new Date()) } : {}),
      }, result.kind, "active-lease"))?.state;
    });
  }
}
