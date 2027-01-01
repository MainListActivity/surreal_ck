import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RosterMeetingFocus } from "@surreal-ck/shared";

/**
 * 会议 SFU 控制面的磁盘持久化。授权真相只有两处：数据库（名册 pass/私有会 v2 状态）
 * 与 LiveKit 上游；快照是「房间 ID → 会议」的索引与运营恢复态——房壳（容量/过期/
 * 房主/会议关联）、录制与转写开关、名册在场链，以及参与者授权证据。
 *
 * 参与者证据（身份/主体/角色/撤权/录制同意）只是索引而非授权终据：索引回答
 * 「重启前谁曾在场、谁已被撤权」。恢复成员租约一律归零，信令对其 503 可重试，
 * 必须经实时核验工作区权限的重新取票链复权；撤权在发生时同步落盘（原子化——
 * 落盘失败整笔回滚、请求失败），索引中已撤权成员缺席即终态，缺证据一律不补权。
 * 名册/bridged 房仍以数据库与 v2 链为权威，参与者证据不参与它们的准入判定。
 *
 * 快照为单文件原子替换（tmp+rename），启动即清残余 tmp；目录 0700、文件 0600，
 * 每次写入后纠正权限。结构完整校验——任何字段畸形即整个快照按没有处理。
 */

export type PersistedSfuRoom = {
  id: string;
  workspace: string;
  host: string;
  seats: number;
  expiresAt: number;
  managed: boolean;
  bridged?: boolean;
  meetingId?: string;
  locked: boolean;
  focus: RosterMeetingFocus;
  nextHand: number;
  transcribing?: boolean;
  transcriptSeq?: number;
  recording?: boolean;
  recordingInterrupted?: boolean;
  recordingStopped?: boolean;
  participants?: PersistedSfuParticipant[];
};

/** 参与者授权证据：服务端落盘的成员资格/角色/租约/录制同意主张。恢复即权威——上游在场只是活性事实，不构成授权。 */
export type PersistedSfuParticipant = {
  id: string;
  subject: string;
  name: string;
  role: string;
  revoked: boolean;
  leaseUntil?: number;
  recordingConsent?: boolean;
  publicationStop?: "pending" | "confirmed";
  publicationEpoch?: number;
};

export type PersistedSfuPresence = {
  identity: string;
  roomId: string;
  workspace: string;
  pass: string;
  generation?: number;
  seen: string[];
  active?: { sid: string; connection: string; at: number };
};

export type SfuStateSnapshot = { version: 1; rooms: PersistedSfuRoom[]; presence?: PersistedSfuPresence[] };

const STATE_FILE = "sfu-state.json";

function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBool(value: unknown): value is boolean {
  return value === true || value === false;
}

function isStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function optStr(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optNum(value: unknown): boolean {
  return value === undefined || isNum(value);
}

function optBool(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

/** 快照结构完整校验：任何房间/在场记录的必需字段缺失或类型畸形，整个快照按没有处理。 */
export function structureValid(parsed: unknown): parsed is SfuStateSnapshot {
  if (typeof parsed !== "object" || parsed === null) return false;
  const snap = parsed as Record<string, unknown>;
  if (snap.version !== 1 || !Array.isArray(snap.rooms)) return false;
  for (const room of snap.rooms) {
    if (typeof room !== "object" || room === null) return false;
    const r = room as Record<string, unknown>;
    if (!isStr(r.id) || !isStr(r.workspace) || !isStr(r.host) || !isNum(r.seats) || !isNum(r.expiresAt)) return false;
    if (!isBool(r.managed) || !isBool(r.locked) || !isNum(r.nextHand)) return false;
    if (!optStr(r.meetingId) || !optBool(r.bridged) || !optBool(r.transcribing) || !optBool(r.recording)
      || !optBool(r.recordingInterrupted) || !optBool(r.recordingStopped) || !optNum(r.transcriptSeq)) return false;
    if (r.participants !== undefined) {
      if (!Array.isArray(r.participants)) return false;
      for (const participant of r.participants) {
        if (typeof participant !== "object" || participant === null) return false;
        const m = participant as Record<string, unknown>;
        if (!isStr(m.id) || !isStr(m.subject) || !isStr(m.role) || !isBool(m.revoked)) return false;
        if (m.leaseUntil !== undefined && !isNum(m.leaseUntil)) return false;
        if (m.name !== undefined && typeof m.name !== "string") return false;
        if (m.recordingConsent !== undefined && typeof m.recordingConsent !== "boolean") return false;
        if (m.publicationEpoch !== undefined && (!Number.isSafeInteger(m.publicationEpoch) || Number(m.publicationEpoch) <= 0 ||
          (m.role !== "listener" && m.role !== "speaker") || (m.role === "listener" && m.publicationStop === undefined))) return false;
        if (m.publicationStop !== undefined && (m.role !== "listener" ||
          (m.publicationStop !== "pending" && m.publicationStop !== "confirmed"))) return false;
      }
    }
    if (typeof r.focus !== "object" && typeof r.focus !== "string") return false;
  }
  if (snap.presence !== undefined) {
    if (!Array.isArray(snap.presence)) return false;
    for (const presence of snap.presence) {
      if (typeof presence !== "object" || presence === null) return false;
      const p = presence as Record<string, unknown>;
      if (!isStr(p.identity) || !isStr(p.roomId) || !isStr(p.workspace) || !isStr(p.pass) || !Array.isArray(p.seen)) return false;
      if (!(p.seen as unknown[]).every(isStr) || (p.generation !== undefined && (!Number.isInteger(p.generation) || Number(p.generation) <= 0))) return false;
      if (p.active !== undefined) {
        const a = p.active as Record<string, unknown>;
        if (typeof a !== "object" || a === null || !isStr(a.sid) || !isStr(a.connection) || !isNum(a.at)) return false;
      }
    }
  }
  return true;
}

/** 写盘 io 接缝：仅测试注入 writeFile/rename 层真实故障用，生产不传。 */
export type SfuStateIo = {
  writeFile?: typeof writeFile;
  rename?: typeof rename;
};

export class SfuStateStore {
  private writing: Promise<void> = Promise.resolve();
  private pending?: string;
  /** 在途写入的保留异常 Promise：writing 链为续写吞错，但撤权等调用方必须看见真实结果。 */
  private inFlight?: Promise<void>;

  /**
   * readonly（桥接进程）：照常 load 供收养，但永不写盘。发布桥接期新旧进程并存，
   * 只有长期驻留的主进程是写者——桥接进程的短暂内存态随切换消亡，不覆盖主进程状态。
   */
  constructor(private readonly directory: string, private readonly readonly = false, private readonly io: SfuStateIo = {}) {}

  get isReadonly(): boolean {
    return this.readonly;
  }

  /** Rolling-release readonly bridge only. The normal durable writer never
   * reads the snapshot on a credential or signaling request. An atomic fresh
   * read prevents a pre-stop bridge snapshot from backing an obsolete grant. */
  readonlyPublicationParticipant(roomId: string, identity: string): PersistedSfuParticipant | undefined {
    if (!this.readonly) return;
    try {
      const state: unknown = JSON.parse(readFileSync(join(this.directory, STATE_FILE), "utf8"));
      if (!structureValid(state)) return;
      const room = state.rooms.find((item) => item.id === roomId && !item.managed && !item.bridged);
      return room?.participants?.find((member) => member.id === identity);
    } catch { return; }
  }

  /**
   * 读取快照并区分三种状态：missing（从未写入，首装或全新主机）、corrupt
   * （文件存在但不可解析——可能是半写或损坏）、ok。三者决定恢复方行为：
   * corrupt/missing 都是「未知」——拒绝凭它验证任何重连，且绝不因此删除上游房间。
   */
  async load(): Promise<{ kind: "ok"; snapshot: SfuStateSnapshot } | { kind: "missing" | "corrupt" }> {
    let raw: string;
    const file = join(this.directory, STATE_FILE);
    // 启动即清残余 tmp：半写的临时文件不是快照，但不能留着冒充下次写入的成果。
    if (!this.readonly) await unlink(`${file}.tmp`).catch(() => undefined);
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return { kind: "missing" };
    }
    // 纠正已有权限：读取成功的文件可能来自宽权限时代，不等下一次写入。
    if (!this.readonly) {
      await chmod(this.directory, 0o700).catch(() => undefined);
      await chmod(file, 0o600).catch(() => undefined);
    }
    try {
      const parsed = JSON.parse(raw) as SfuStateSnapshot;
      if (!structureValid(parsed)) return { kind: "corrupt" };
      return { kind: "ok", snapshot: parsed };
    } catch {
      console.error("[meeting-sfu] 控制面快照损坏，按未知处理：不收养、不删除上游房间");
      return { kind: "corrupt" };
    }
  }

  private lastWritten = "";

  /**
   * 写穿：落盘经 writing 链串行合流。失败向调用方传播——由调用方决定让请求失败或告警，不在此静默。
   * 去重只在写成功后生效：lastWritten 记录的是已落盘内容，写失败不更新——
   * 相同内容在下一次 schedule 仍会写，杜绝「失败被去重吞掉永不再写」。
   */
  schedule(serialized: string): void {
    if (serialized === this.lastWritten && !this.pending) return;
    this.pending = serialized;
    // 浮游调用的拒绝在此吞掉：需要看见失败的路径（serial 收尾）await 自己的 flush()。
    void this.flush().catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.readonly) {
      this.pending = undefined;
      return;
    }
    const serialized = this.pending;
    // 无新内容时返回保留异常的在途写入：撤权等调用方等待的必须是「本次」真实写盘——
    // writing 链为续写吞错，绝不能让撤权等到已吞掉异常的队列 Promise。
    if (!serialized) return this.inFlight ?? Promise.resolve();
    this.pending = undefined;
    const writeFileIo = this.io.writeFile ?? writeFile;
    const renameIo = this.io.rename ?? rename;
    const write = this.writing.then(async () => {
      await mkdir(this.directory, { recursive: true });
      // 纠正已有权限：目录可能由早期版本或人工操作以宽权限创建。
      await chmod(this.directory, 0o700);
      const target = join(this.directory, STATE_FILE);
      const parsed = JSON.parse(serialized) as SfuStateSnapshot;
      if (parsed.rooms.length === 0) {
        // 散会必删：没有进行中会议时磁盘不留控制面状态。删除失败与写失败同罪——
        // 向调用方传播，由 serial 收尾告警，不静默。ENOENT（本就不存在）不算失败。
        await unlink(target).catch((error: NodeJS.ErrnoException) => {
          if (error?.code !== "ENOENT") throw error;
        });
        this.lastWritten = serialized;
        return;
      }
      const tmp = `${target}.tmp`;
      await writeFileIo(tmp, serialized, { mode: 0o600 });
      // Establish final mode before the atomic commit; no fallible file operation
      // after rename can turn an already committed authorization into a failed write.
      await chmod(tmp, 0o600);
      await renameIo(tmp, target);
      this.lastWritten = serialized;
    });
    this.writing = write.catch(() => undefined);
    this.inFlight = write;
    // 写结清即解除在途记录，避免陈旧结果（尤其陈旧失败）误传给后续无关调用方。
    const clear = () => { if (this.inFlight === write) this.inFlight = undefined; };
    write.then(clear, clear);
    return write;
  }
}
