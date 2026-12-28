import { randomUUID } from "node:crypto";
import { DateTime, RecordId, SurrealError } from "surrealdb";
import { toIsoDateTimeString } from "../db/surreal-values";
import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { HttpError } from "../http-error";
import { signPayload, verifySignature } from "../secure-token";
import { sealedSpoolCleanup, type SpoolPurge } from "./evidence-spool";
import { privateEvidenceDirectory } from "./evidence-filesystem";
import { EvidenceJobs, type EvidenceJob, type EvidenceJobAbandonCheck } from "./evidence-jobs";
import { MeetingEvidenceLedger, type EvidenceArtifact, type EvidenceEvent } from "./evidence-ledger";
import { deriveEvidenceWorkspaceKey, evidenceHash, evidenceJson, EvidenceVault, isCorrectionRecord, type EvidenceJson, type EvidenceScope } from "./evidence-vault";
import { getRosterMeetingSession, type RosterQuery } from "./roster-gateway";
import { sendOpsAlert } from "../ops-alert/ops-alert";
import { rows } from "./roster-votes";

const day = 86_400_000;
const ticketTtl = 60_000;
const deny = () => new HttpError(403, "meeting-evidence-denied", "无权下载会议存证包");
const deleted = () => new HttpError(410, "meeting-evidence-deleted", "该会议的存证包已删除");
const deletionIncomplete = () => new HttpError(410, "meeting-evidence-deletion-incomplete", "该会议的存证包已停止下载，但删除尚未完成，请重新执行删除");
const held = () => new HttpError(409, "meeting-evidence-held", "工作区处于法律保留状态，存证包和更正记录都不能删除");
const deletion = "audit/delete-intent.json";
const managedCompletion = "audit/delete-managed-complete.json";
const completion = "audit/delete-complete.json";
const conflict = () => new HttpError(409, "meeting-evidence-conflict", "会议存证尚未封存或工作区投影与可信根不一致");
const digest = (value: string) => evidenceHash(Buffer.from(value)).toString("hex");
const scoped = (workspace: string, meeting: string) => ({ workspace, meeting: digest(meeting) });
const projectionId = (meeting: string) => new RecordId("meeting_evidence_archive", digest(meeting));
export type EvidenceProjectionInput = { meeting: string; root_sha256: Uint8Array; sealed_at: DateTime; retain_until: DateTime };
type Projection = { meeting: string; root_sha256: Uint8Array | ArrayBuffer; sealed_at: DateTime; retain_until: DateTime };

/** 工作区级法律保留。读不到登记时拒绝删除，不按未保留处理。 */
export async function workspaceHeld(workspace: string, system?: RosterQuery): Promise<boolean> {
  const db = system ?? await getRootDatabaseSession("_system");
  const [found] = rows<{ hold: boolean | null }>(await db.query(
    "SELECT hosted_retention_hold ?? false AS hold FROM workspace WHERE db_name = $workspace LIMIT 1;", { workspace }));
  if (typeof found?.hold !== "boolean") throw new Error("无法确认工作区的法律保留状态");
  return found.hold;
}

export class MeetingEvidenceArchive {
  private readonly writers = new Map<string, Promise<void>>();
  private readonly ledger: MeetingEvidenceLedger;

  constructor(
    private readonly vault: EvidenceVault,
    private readonly signingKey: string,
    private readonly retentionDays: number,
    private readonly dbFor: (workspace: string) => Promise<RosterQuery> = getRosterMeetingSession,
    private readonly now = Date.now,
    private readonly cleanupSpool?: SpoolPurge,
    private readonly isHeld: (workspace: string) => Promise<boolean> = (workspace) => workspaceHeld(workspace),
    private readonly alert: typeof sendOpsAlert = sendOpsAlert,
  ) { this.ledger = new MeetingEvidenceLedger(vault); }

  private async withWriter<T>(workspace: string, meeting: string, run: () => Promise<T>) {
    const key = JSON.stringify([workspace, meeting]);
    const result = (this.writers.get(key) ?? Promise.resolve()).then(run);
    const tail = result.then(() => {}, () => {});
    this.writers.set(key, tail);
    try { return await result; }
    finally { if (this.writers.get(key) === tail) this.writers.delete(key); }
  }

  append(workspace: string, meeting: string, event: EvidenceEvent) {
    // 取消发布可能在散会后到达，已封存的账本无需再收录该通知。
    return this.ledger.append(scoped(workspace, meeting), event, { whileOpen: event.kind === "track-unpublished" });
  }

  events(workspace: string, meeting: string) {
    return this.ledger.events(scoped(workspace, meeting));
  }

  pendingArtifact(workspace: string, meeting: string, path: string) {
    return this.ledger.pendingArtifact(scoped(workspace, meeting), path);
  }

  finalization(finalize: (job: EvidenceJob) => Promise<void>, abandonReason?: EvidenceJobAbandonCheck) {
    return new EvidenceJobs(this.vault, finalize, abandonReason);
  }

  async seal(workspace: string, meeting: string, at: string, metadata: EvidenceJson, artifacts: ReadonlyMap<string, EvidenceArtifact>, project?: (projection: EvidenceProjectionInput) => Promise<void>) {
    return this.withWriter(workspace, meeting, async () => {
      const scope = scoped(workspace, meeting);
      if (await this.vault.read(scope, deletion)) throw deleted();
      if (await this.hasRoot(workspace, meeting)) return this.publishExisting(workspace, meeting, project);
      const retainUntil = new Date(Date.parse(at) + this.retentionDays * day).toISOString();
      await this.ledger.seal(scope, at, { meeting, sealedAt: at, retainUntil, meetingMetadata: metadata }, artifacts);
      return this.publishExisting(workspace, meeting, project);
    });
  }

  async publish(workspace: string, meeting: string, project?: (projection: EvidenceProjectionInput) => Promise<void>) {
    if (await this.vault.read(scoped(workspace, meeting), deletion)) return;
    await this.publishExisting(workspace, meeting, project);
  }

  private async publishExisting(workspace: string, meeting: string, project?: (projection: EvidenceProjectionInput) => Promise<void>) {
    const scope = scoped(workspace, meeting);
    const root = await this.vault.read(scope, "root.sha256");
    if (!root) throw conflict();
    const manifest = await this.ledger.verifiedManifest(scope, root.toString("hex"));
    const { sealedAt: at, retainUntil } = manifest.metadata as { sealedAt: string; retainUntil: string };
    const db = await this.dbFor(workspace);
    const id = projectionId(meeting);
    const previous = await this.projection(db, meeting);
    if (!previous) {
      try {
        const projection = { meeting, root_sha256: new Uint8Array(root), sealed_at: new DateTime(new Date(at)),
          retain_until: new DateTime(new Date(retainUntil)) };
        if (project) await project(projection);
        else await db.query("CREATE $id CONTENT $projection;", { id, projection });
      } catch (error) {
        if (!(error instanceof SurrealError) || !await this.projection(db, meeting)) throw error;
      }
    }
    const status = await this.sealedStatus(workspace, meeting);
    if (this.cleanupSpool && !await this.vault.read(scope, "audit/seal-spool-complete.json")) {
      const receipt = (operation: string) => evidenceJson({ operation, workspace, meeting, root: status.root,
        at: new Date(this.now()).toISOString(), subject: "meeting-seal-worker" });
      await this.vault.create(scope, "audit/seal-spool-intent.json", receipt("seal-spool-intent"));
      await this.cleanupSpool(workspace, meeting, manifest, await this.ledger.events(scope));
      await this.vault.create(scope, "audit/seal-spool-complete.json", receipt("seal-spool-complete"));
    }
    return status;
  }

  private async projection(db: RosterQuery, meeting: string) {
    return rows<Projection>(await db.query("SELECT * FROM $id;", { id: projectionId(meeting) }))[0];
  }

  async status(workspace: string, meeting: string) {
    await this.assertNotDeleted(workspace, meeting);
    return this.sealedStatus(workspace, meeting);
  }

  /** 已开始删除时：全部确认删除为 complete，否则为 incomplete（含更正记录仍有残留）。 */
  async deletionState(workspace: string, meeting: string): Promise<"incomplete" | "complete" | undefined> {
    const scope = scoped(workspace, meeting);
    if (!await this.vault.read(scope, deletion)) return;
    return await this.vault.read(scope, managedCompletion) && !(await this.savedCorrections(scope)).length ? "complete" : "incomplete";
  }

  private async assertNotDeleted(workspace: string, meeting: string) {
    const state = await this.deletionState(workspace, meeting);
    if (state) throw state === "complete" ? deleted() : deletionIncomplete();
  }

  private async sealedStatus(workspace: string, meeting: string) {
    const scope = scoped(workspace, meeting);
    const trusted = await this.vault.read(scope, "root.sha256");
    if (!trusted) throw conflict();
    const projection = await this.projection(await this.dbFor(workspace), meeting);
    const projected = projection?.root_sha256 instanceof ArrayBuffer ? new Uint8Array(projection.root_sha256) : projection?.root_sha256;
    if (!projection || projection.meeting !== meeting || !(projected instanceof Uint8Array) || !trusted.equals(projected)) throw conflict();
    const root = trusted.toString("hex");
    const manifest = await this.ledger.verifiedManifest(scope, root);
    const metadata = manifest.metadata as { retainUntil?: string; sealedAt?: string };
    const retainUntil = metadata.retainUntil;
    const sealedAt = metadata.sealedAt;
    if (!retainUntil || !sealedAt || retainUntil !== toIsoDateTimeString(projection.retain_until)
      || sealedAt !== toIsoDateTimeString(projection.sealed_at)) throw conflict();
    return { root, retainUntil, sealedAt,
      backupReminder: Date.parse(retainUntil) - this.now() <= 30 * day };
  }

  async hasRoot(workspace: string, meeting: string) {
    return !!await this.vault.read(scoped(workspace, meeting), "root.sha256");
  }

  /** 与存证包内容放在同一目录，备份、恢复和删除都按包内容处理。早期版本存在审计目录，仍可读取和删除。 */
  private correctionPaths(version: number) {
    return [`files/correction-v${version}.json`, `audit/correction-v${version}.json`] as const;
  }

  private async savedCorrections(scope: EvidenceScope): Promise<string[]> {
    const saved: string[] = [];
    for (const directory of ["files", "audit"]) {
      for (const name of await this.vault.list(scope, directory)) {
        const path = `${directory}/${name}`;
        // 删除后保留空占位，防止迟到的写入重新出现。
        if (isCorrectionRecord(path) && await this.vault.exists(scope, path)) saved.push(path);
      }
    }
    return saved;
  }

  /**
   * 更正记录另存一份，写明对应的原包。原包及其清单不改动。没有原包时返回 false。
   * 原包已删除或正在删除时不再保存。
   */
  recordCorrection(workspace: string, meeting: string, version: number, digest: string, correction: EvidenceJson): Promise<boolean> {
    return this.withWriter(workspace, meeting, async () => {
      const scope = scoped(workspace, meeting);
      if (await this.vault.read(scope, deletion)) return true;
      const saved = await this.readCorrection(workspace, meeting, version);
      if (saved) {
        if (saved.digest !== digest) throw new Error("会议更正记录与已保存版本不同");
        return true;
      }
      const root = await this.vault.read(scope, "root.sha256");
      if (!root) return false;
      const { sealedAt } = (await this.ledger.verifiedManifest(scope, root.toString("hex"))).metadata as { sealedAt: string };
      const [path] = this.correctionPaths(version);
      const created = await this.vault.create(scope, path, evidenceJson({ schema: "roster-result-correction-v1", workspace, meeting, version, digest,
        originalPackage: { root: root.toString("hex"), sealedAt, tallyVersion: 1 }, correction }));
      // 另一进程可能在保存期间开始删除：删除方先写意图再列出记录，这里保存后复查，两边至少有一方能看到对方。
      if (created && await this.vault.read(scope, deletion) && !await this.isHeld(workspace)) await this.vault.removePayload(scope, path);
      return true;
    });
  }

  async readCorrection(workspace: string, meeting: string, version: number) {
    for (const path of this.correctionPaths(version)) {
      const bytes = await this.vault.read(scoped(workspace, meeting), path);
      if (bytes) return JSON.parse(bytes.toString("utf8")) as { version: number; digest: string; originalPackage: { root: string; sealedAt: string; tallyVersion: number } };
    }
    return null;
  }

  async correction(workspace: string, meeting: string, version: number) {
    await this.assertNotDeleted(workspace, meeting);
    return this.readCorrection(workspace, meeting, version);
  }

  private async audit(workspace: string, meeting: string, nonce: string, subject: string, operation: "grant" | "download") {
    return this.vault.create(scoped(workspace, meeting), `audit/${nonce}-${operation}.json`, evidenceJson({
      operation, subject, at: new Date(this.now()).toISOString(),
    }));
  }

  private confirmationBinding(workspace: string, meeting: string, subject: string, root: string, expires: string) {
    return JSON.stringify(["delete-sealed-evidence-v1", workspace, meeting, subject, root, expires]);
  }

  async deletionConfirmation(workspace: string, meeting: string, subject: string) {
    const { root } = await this.sealedStatus(workspace, meeting);
    if (await this.deletionState(workspace, meeting) === "complete") throw deleted();
    if (await this.isHeld(workspace)) throw held();
    const expires = String(this.now() + ticketTtl);
    return { confirmation: expires + "." + signPayload(this.confirmationBinding(workspace, meeting, subject, root, expires), this.signingKey) };
  }

  deleteSealed(workspace: string, meeting: string, subject: string, confirmation?: string) {
    return this.withWriter(workspace, meeting, () => this.purgeSealed(workspace, meeting, subject, confirmation));
  }

  private async purgeSealed(workspace: string, meeting: string, subject: string, confirmation?: string) {
    const scope = scoped(workspace, meeting);
    const { root } = await this.sealedStatus(workspace, meeting);
    if (!meeting.startsWith("daily:")) {
      const [, expires, signature] = /^(\d{13})\.([A-Za-z0-9_-]{43})$/u.exec(confirmation ?? "") ?? [];
      if (!expires || !signature || Number(expires) <= this.now() || !verifySignature(
        this.confirmationBinding(workspace, meeting, subject, root, expires), signature, this.signingKey)) throw deny();
    }
    if (await this.deletionState(workspace, meeting) === "complete") throw deleted();
    if (await this.isHeld(workspace)) throw held();
    // A failed purge remains revoked and retryable. Both receipts are create-only.
    const receipt = (operation: string) => evidenceJson({ operation, workspace, meeting, root, subject, at: new Date(this.now()).toISOString() });
    await this.vault.create(scope, deletion, receipt("delete-intent"));
    try {
      // 先删更正记录再删包：任何一步中断都不会留下「包已删、记录还在」。
      for (const path of await this.savedCorrections(scope)) await this.vault.removePayload(scope, path);
      await this.ledger.purgePayloads(scope, root);
      if (this.cleanupSpool) {
        const manifest = await this.ledger.verifiedManifest(scope, root);
        await this.cleanupSpool(workspace, meeting, manifest, await this.ledger.events(scope));
      }
      if ((await this.savedCorrections(scope)).length) throw new Error("会议更正记录仍可读，不可确认删除完成");
      await this.vault.create(scope, completion, receipt("delete-complete"));
      await this.vault.create(scope, managedCompletion, receipt("delete-managed-complete"));
    } catch (error) {
      console.error("[meeting-evidence] 存证包删除未完成，需重新执行删除", { workspace, meeting: scope.meeting });
      void this.alert({ key: `meeting-evidence-deletion:${workspace}:${scope.meeting}`, severity: "critical",
        title: "会议存证包删除未完成，需重新执行删除", detail: { workspace, meeting: scope.meeting, errorName: error instanceof Error ? error.name : typeof error } })
        .catch(() => undefined);
      throw error;
    }
  }

  async grant(workspace: string, meeting: string, subject: string) {
    const status = await this.status(workspace, meeting);
    const nonce = randomUUID();
    const expiresAt = this.now() + ticketTtl;
    const binding = `${expiresAt}.${nonce}`;
    const signature = signPayload(JSON.stringify([workspace, meeting, subject, binding]), this.signingKey);
    await this.audit(workspace, meeting, nonce, subject, "grant");
    return { ...status, expiresAt, token: `${binding}.${signature}` };
  }

  async download(workspace: string, meeting: string, subject: string, token: string) {
    const [, expires, nonce, signature] = /^(\d{13})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/u.exec(token) ?? [];
    if (!expires || !nonce || !signature) throw deny();
    if (Number(expires) <= this.now() || !verifySignature(JSON.stringify([workspace, meeting, subject, `${expires}.${nonce}`]),
      signature, this.signingKey)) throw deny();
    const status = await this.status(workspace, meeting);
    const blob = await this.ledger.exportPackage(scoped(workspace, meeting), status.root);
    if (!await this.audit(workspace, meeting, nonce, subject, "download")) throw deny();
    await this.assertNotDeleted(workspace, meeting);
    return blob;
  }
}

export function configuredMeetingEvidence(): MeetingEvidenceArchive | undefined {
  const { MEETING_EVIDENCE_DIR: directory, MEETING_EVIDENCE_MASTER_KEY: key, MEETING_EVIDENCE_RETENTION_DAYS: retention } = env;
  if (!directory && !key) return;
  if (!directory || !key) {
    throw new Error("会议存证目录、密钥或保留期配置无效");
  }
  const master = Buffer.from(key, "hex");
  return new MeetingEvidenceArchive(new EvidenceVault(privateEvidenceDirectory(directory), deriveEvidenceWorkspaceKey(master)),
    signPayload("meeting-evidence-download-v1", key), retention, undefined, undefined, sealedSpoolCleanup(env.MEETING_EGRESS_SPOOL));
}
