import { RecordId } from "surrealdb";
import { withDeadline } from "../db/operation-deadline";
import { HttpError } from "../http-error";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { WORKSPACE_READ_ONLY } from "../workspaces/workspace-write-access";
import type { ActiveBallotMeeting, BallotCoverage, CaptureOutcome } from "./roster-ballot-continuity";
import type { RosterQuery } from "./roster-gateway";
import { recordDigest } from "./roster-votes";

export const BALLOT_SNAPSHOT_LOOP = "roster-ballot-snapshot";
export const BALLOT_SNAPSHOT_INTERVAL_MS = 30_000;

/** 平时每场会议的核对间隔；距到期不足 NEAR 时每轮核对。 */
const REFRESH = 5 * 60_000;
const NEAR = 10 * 60_000;
/** 距到期不足此时长仍没有可用快照，按最高级别告警。 */
const URGENT = 30 * 60_000;
const DAY = 86_400_000;
/** 连续失败次数，或距上次成功的时长，任一达到即告警。 */
const FAILURES = 3;
const STALE = 15 * 60_000;
const CONCURRENCY = 4;
const CAPTURE_TIMEOUT = 60_000;
const QUERY_TIMEOUT = 15_000;
const SEND_TIMEOUT = 15_000;

const UNBOUND = "meeting-roster-unbound";
const TABLE = "roster_meeting_ballot_alert";
const LOOP_KEY = "roster-ballot-snapshot-loop";
const workspaceKey = (database: string) => `roster-ballot-snapshot-stale:${database}`;
const missingKey = (database: string, meeting: string) => `roster-ballot-snapshot-missing:${database}:${recordDigest(meeting).slice(0, 16)}`;

type AlertKind = "loop" | "workspace" | "missing";
export type BallotAlertRow = { kind: AlertKind; database?: string; meeting?: string };
export type BallotAlertStorage = {
  load(): Promise<BallotAlertRow[]>;
  save(key: string, row: BallotAlertRow): Promise<void>;
  remove(key: string): Promise<void>;
};
type Ballots = {
  active(): Promise<ActiveBallotMeeting[]>;
  capture(database: string, meeting: string): Promise<CaptureOutcome>;
  coverage(database: string, meeting: string): Promise<BallotCoverage>;
  preserve(database: string, meeting: string): Promise<boolean>;
};
type Watch = {
  database: string; meeting: string; until?: number;
  /** 最近一次确认正常的时间；从未成功时为首次发现时间。 */
  healthyAt: number; nextAt: number; faults: number; checked: boolean;
  /** 还有未截止的表决。 */
  open: boolean;
  /** 已确认快照覆盖全部未截止表决；undefined 表示尚无法确认。 */
  usable?: boolean;
  reason?: string;
  /** 到期时的计票依据已保留，并且已登记有人投票。 */
  basisUsed?: boolean;
  /** 每次发布表决加一。发布前开始的采集不能证明新表决已有快照。 */
  epoch: number;
};
type OpenAlert = {
  row: BallotAlertRow; firing: OpsAlert; sent: boolean; saved: boolean; recovery?: OpsAlert; recoverySent?: boolean;
};

export class RosterBallotSweepError extends Error {
  constructor(faults: number) {
    super(`${faults} 场会议的表决快照未能采集`);
    this.name = "RosterBallotSweepError";
  }
}

/** 系统库保存已发出的告警，后端重启后不重复发送，也不漏掉恢复通知。 */
export class RosterBallotAlertStore implements BallotAlertStorage {
  constructor(private readonly run: RosterQuery["query"]) {}

  async load(): Promise<BallotAlertRow[]> {
    const result = await this.run(`SELECT kind, database, meeting FROM ${TABLE};`);
    return (Array.isArray(result) ? result.at(-1) : []) as BallotAlertRow[];
  }
  async save(key: string, row: BallotAlertRow) {
    await this.run("UPSERT $id MERGE $row RETURN NONE;", { id: new RecordId(TABLE, recordDigest(key)), row });
  }
  async remove(key: string) {
    await this.run("DELETE $id RETURN NONE;", { id: new RecordId(TABLE, recordDigest(key)) });
  }
}

const timeout = () => new HttpError(503, "meeting-ballot-snapshot-timeout", "表决快照操作超时");
const bounded = <T>(ms: number, run: () => Promise<T>) => withDeadline(ms, timeout(), run);
const watchKey = (database: string, meeting: string) => `${database}/${meeting}`;
const reasonOf = (error: unknown) => error instanceof HttpError ? error.code : error instanceof Error ? error.name : typeof error;
/** 会议自身的条件不允许采集，不是后台故障。没有快照时仍由到期前告警提示。 */
const refused = (error: unknown) => error instanceof HttpError
  && (error.code === WORKSPACE_READ_ONLY || error.code === "meeting-archive-roster-limit");

/**
 * 表决快照巡检：采集、判断健康、告警与恢复通知。
 * 告警只含工作区与会议的内部编号、时间和错误码。
 */
export class RosterBallotMonitor {
  private readonly watches = new Map<string, Watch>();
  private readonly alerts = new Map<string, OpenAlert>();
  private loopFaults = 0;
  private loopReason = "";
  private restored = false;
  private running?: Promise<void>;

  constructor(
    private readonly ballots: Ballots,
    private readonly storage: BallotAlertStorage,
    private readonly send: (alert: OpsAlert) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  scan(): Promise<void> {
    this.running ??= this.sweep().finally(() => { this.running = undefined; });
    return this.running;
  }

  /** 供关停流程等待在途的一轮。 */
  async idle() { await this.running?.catch(() => undefined); }

  /** 刚发布表决：旧快照不含新表决，立即采集。失败由巡检补采。 */
  async published(database: string, meeting: string) {
    const watch = this.watch(database, meeting);
    watch.open = true;
    watch.usable = undefined;
    watch.nextAt = 0;
    watch.epoch++;
    await this.capture(watch);
  }

  private watch(database: string, meeting: string): Watch {
    const key = watchKey(database, meeting);
    let watch = this.watches.get(key);
    if (!watch) {
      watch = { database, meeting, healthyAt: this.now(), nextAt: 0, faults: 0, checked: false, open: true, epoch: 0 };
      this.watches.set(key, watch);
    }
    return watch;
  }

  private async sweep() {
    if (!this.restored) await this.restore();
    let faults = 0;
    let failure: unknown;
    try {
      const active = await bounded(QUERY_TIMEOUT, () => this.ballots.active());
      this.loopFaults = 0;
      const seen = new Set<string>();
      for (const { database, meeting, remaining } of active) {
        seen.add(watchKey(database, meeting));
        this.watch(database, meeting).until = remaining === undefined ? undefined : this.now() + remaining;
      }
      for (const key of this.watches.keys()) if (!seen.has(key)) this.watches.delete(key);
      const queue = [...this.watches.values()]
        .sort((left, right) => (left.until ?? Infinity) < (right.until ?? Infinity) ? -1 : 1);
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        for (let watch = queue.shift(); watch; watch = queue.shift()) if (!await this.check(watch)) faults++;
      }));
    } catch (error) {
      this.loopFaults++;
      this.loopReason = reasonOf(error);
      failure = error;
    }
    this.assess(failure === undefined);
    await this.flush();
    if (failure !== undefined) throw failure;
    if (faults) throw new RosterBallotSweepError(faults);
  }

  private remaining(watch: Watch) { return watch.until === undefined ? Infinity : watch.until - this.now(); }

  /** 返回 false 表示后台故障。 */
  private async check(watch: Watch): Promise<boolean> {
    const remaining = this.remaining(watch);
    let ok = true;
    if (remaining > 0) {
      watch.basisUsed = false;
      if (remaining <= NEAR || watch.nextAt <= this.now()) ok = await this.capture(watch);
    } else if (remaining > -DAY && !watch.basisUsed) {
      // 到期后立即单独保留最后一份快照，续费后的刷新不会覆盖它。
      try { watch.basisUsed = await bounded(CAPTURE_TIMEOUT, () => this.ballots.preserve(watch.database, watch.meeting)); }
      catch (error) { if (!refused(error)) return this.fault(watch, error); }
    }
    // 到期后不再采集，只确认已有快照。
    if (remaining <= 0 && watch.usable === true) this.healthy(watch);
    else if (remaining <= URGENT && watch.open) {
      if (watch.usable !== true) ok = await this.confirm(watch) && ok;
    }
    return ok;
  }

  private async capture(watch: Watch): Promise<boolean> {
    const { epoch } = watch;
    try {
      const outcome = await bounded(CAPTURE_TIMEOUT, () => this.ballots.capture(watch.database, watch.meeting));
      if (outcome === "unready") throw new HttpError(503, "meeting-ballot-snapshot-unready", "工作区尚未完成迁移");
      if (epoch !== watch.epoch) return true;
      this.healthy(watch);
      watch.open = outcome !== "skipped";
      watch.usable = outcome === "written" || outcome === "unchanged" ? true : undefined;
      watch.reason = outcome === "unbound" ? UNBOUND : undefined;
      return true;
    } catch (error) {
      if (refused(error)) {
        this.healthy(watch);
        watch.usable = undefined;
        watch.reason = reasonOf(error);
        return true;
      }
      return this.fault(watch, error);
    }
  }

  /** 采集没有成功时，确认已有快照是否仍覆盖全部未截止的表决。 */
  private async confirm(watch: Watch): Promise<boolean> {
    try {
      const coverage = await bounded(QUERY_TIMEOUT, () => this.ballots.coverage(watch.database, watch.meeting));
      watch.open = coverage !== "none";
      // 名册表已不可用时，已有快照也无法通过投票时的核对。
      watch.usable = coverage === "covered" && watch.reason !== UNBOUND;
      // 到期后只核对，不采集；读取成功即为正常。
      if (this.remaining(watch) <= 0) this.healthy(watch);
      return true;
    } catch (error) {
      if (refused(error)) { watch.open = false; return true; }
      // 同一轮采集已计过一次失败。
      if (this.remaining(watch) <= 0) this.fault(watch, error);
      return false;
    }
  }

  private healthy(watch: Watch) {
    watch.healthyAt = this.now();
    watch.nextAt = this.now() + REFRESH;
    watch.faults = 0;
    watch.checked = true;
  }

  private fault(watch: Watch, error: unknown): false {
    watch.faults++;
    watch.checked = true;
    watch.nextAt = 0;
    watch.reason = reasonOf(error);
    console.error("[meeting-roster] 表决快照采集失败，将在下轮重试", { errorName: watch.reason });
    return false;
  }

  private assess(reached: boolean) {
    if (reached) this.resolve(LOOP_KEY, "表决快照巡检已恢复", {});
    else if (this.loopFaults >= FAILURES) {
      this.raise(LOOP_KEY, { kind: "loop" }, "warning", "表决快照巡检连续失败", { error: this.loopReason, failures: this.loopFaults });
    }

    const workspaces = new Map<string, Watch[]>();
    for (const watch of this.watches.values()) workspaces.set(watch.database, [...workspaces.get(watch.database) ?? [], watch]);
    for (const [database, watches] of workspaces) {
      const failing = watches.filter((watch) => watch.faults >= FAILURES || (reached && this.now() - watch.healthyAt >= STALE));
      const key = workspaceKey(database);
      const expiresAt = this.expiry(watches[0]!);
      if (failing.length) {
        this.raise(key, { kind: "workspace", database }, "warning", "工作区表决快照持续采集失败", {
          workspace: database, expiresAt, meetings: failing.length, error: failing[0]!.reason,
          lastHealthyAt: new Date(Math.min(...failing.map(({ healthyAt }) => healthyAt))).toISOString(),
        });
      } else if (reached && watches.every(({ checked, faults }) => checked && !faults)) {
        const expired = this.remaining(watches[0]!) <= 0;
        this.resolve(key, expired ? "工作区已到期，不再采集表决快照" : "工作区表决快照采集已恢复",
          { workspace: database, expiresAt, outcome: expired ? "expired" : "captured" });
      }
    }

    for (const watch of this.watches.values()) {
      const { database, meeting } = watch;
      const key = missingKey(database, meeting);
      const remaining = this.remaining(watch);
      const detail = { workspace: database, meeting, expiresAt: this.expiry(watch) };
      const urgent = remaining <= URGENT && remaining > -DAY && watch.open;
      // 单次读取失败不能断定没有快照；数据库整体不可用时按连续失败次数判断。
      const missing = watch.usable === false || (watch.usable === undefined && Math.max(watch.faults, this.loopFaults) >= FAILURES);
      if (urgent && missing) {
        this.raise(key, { kind: "missing", database, meeting }, "critical",
          remaining > 0 ? "工作区即将到期，进行中的表决没有可用快照" : "工作区已到期，进行中的表决没有可用快照",
          { ...detail, reason: watch.reason ?? "meeting-ballot-snapshot-missing" });
      } else if (reached && watch.checked && !watch.faults) {
        if (!watch.open) this.resolve(key, "表决已结束，不再需要快照", { ...detail, outcome: "poll-ended" });
        else if (watch.usable) this.resolve(key, "进行中的表决已有可用快照", { ...detail, outcome: "captured" });
        else if (!urgent) this.resolve(key, "工作区到期时间已延后，表决仍没有可用快照", { ...detail, outcome: "expiry-extended" });
      }
    }

    // 会议已结束或工作区已停用，不再出现在巡检清单中。
    if (reached) for (const [key, { row }] of this.alerts) {
      if (row.kind === "workspace" && !workspaces.has(row.database!)) {
        this.resolve(key, "工作区表决快照不再需要采集", { workspace: row.database, outcome: "meeting-ended" });
      } else if (row.kind === "missing" && !this.watches.has(watchKey(row.database!, row.meeting!))) {
        this.resolve(key, "会议已结束，不再需要表决快照", { workspace: row.database, meeting: row.meeting, outcome: "meeting-ended" });
      }
    }
  }

  private expiry({ until }: Watch) { return until === undefined ? undefined : new Date(until).toISOString(); }

  private raise(key: string, row: BallotAlertRow, severity: OpsAlert["severity"], title: string, detail: Record<string, unknown>) {
    const current = this.alerts.get(key);
    // 恢复通知尚未发出又再次失败：视为同一问题仍在持续。
    if (current && !current.recoverySent) {
      current.recovery = undefined;
      if (!current.sent) current.firing = { key, severity, title, detail };
      return;
    }
    this.alerts.set(key, { row, firing: { key, severity, title, detail }, sent: false, saved: false });
  }

  /** 故障告警尚未送达时也不丢弃，投递时按先故障、后恢复的顺序补发。 */
  private resolve(key: string, title: string, detail: Record<string, unknown>) {
    const current = this.alerts.get(key);
    if (!current || current.recovery) return;
    current.recovery = { key: `${key}:recovered`, severity: "info", title, detail: { ...detail, recovers: key } };
  }

  private async restore() {
    try {
      for (const row of await bounded(QUERY_TIMEOUT, () => this.storage.load())) {
        const key = row.kind === "loop" ? LOOP_KEY : row.kind === "workspace" ? workspaceKey(row.database!) : missingKey(row.database!, row.meeting!);
        const current = this.alerts.get(key);
        if (current) current.saved = true;
        else this.alerts.set(key, { row, firing: { key, severity: "warning", title: "" }, sent: true, saved: true });
      }
      this.restored = true;
    } catch (error) {
      console.error("[meeting-roster] 表决快照告警状态读取失败，将在下轮重试", { errorName: reasonOf(error) });
    }
  }

  /** 每条告警独立投递。发送或登记失败的留到下一轮。 */
  private async flush() {
    await Promise.all([...this.alerts].map(async ([key, alert]) => {
      try {
        if (!alert.sent) {
          await bounded(SEND_TIMEOUT, () => this.send(alert.firing));
          alert.sent = true;
        }
        if (alert.recovery && !alert.recoverySent) {
          await bounded(SEND_TIMEOUT, () => this.send(alert.recovery!));
          alert.recoverySent = true;
        }
        if (alert.recoverySent) {
          await bounded(QUERY_TIMEOUT, () => this.storage.remove(key));
          this.alerts.delete(key);
        } else if (!alert.saved) {
          await bounded(QUERY_TIMEOUT, () => this.storage.save(key, alert.row));
          alert.saved = true;
        }
      } catch (error) {
        console.error("[meeting-roster] 表决快照告警待重试", { key, errorName: reasonOf(error) });
      }
    }));
  }
}
