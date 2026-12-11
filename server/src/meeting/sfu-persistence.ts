import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MeetingSfuRole, RosterMeetingFocus } from "@surreal-ck/shared";

/**
 * 会议 SFU 控制面的磁盘持久化：房间、参与者、租约、会控与录制/转写开关的
 * 快照写穿，供进程重启后收养仍在 LiveKit 上游存活的房间。发布重启不再
 * 终结会议——授权链（authorizeSignal/findLease）所需的内存态全部由快照重建。
 *
 * 快照为单文件原子替换（tmp+rename），目录 0700、文件 0600，每次写入后纠正权限。
 * 转写正文不落盘：重启丢失重启窗口内未入库的片段，由客户端提示告知，不在磁盘留明文。
 */

export type PersistedSfuParticipant = {
  id: string;
  memberSubject: string;
  name: string;
  role: MeetingSfuRole;
  leaseUntil: number;
  externalSession?: string;
  recordingConsent?: boolean;
  entered?: boolean;
  revoked?: boolean;
  pendingRemoval?: boolean;
  raisedAt?: number;
  handOrder?: number;
};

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
  participants: PersistedSfuParticipant[];
};

export type PersistedSfuPresence = {
  identity: string;
  roomId: string;
  workspace: string;
  pass: string;
  seen: string[];
  active?: { sid: string; connection: string; at: number };
};

export type SfuStateSnapshot = { version: 1; rooms: PersistedSfuRoom[]; presence?: PersistedSfuPresence[] };

const STATE_FILE = "sfu-state.json";

export class SfuStateStore {
  private writing: Promise<void> = Promise.resolve();
  private pending?: SfuStateSnapshot;

  /**
   * readonly（桥接进程）：照常 load 供收养，但永不写盘。发布桥接期新旧进程并存，
   * 只有长期驻留的主进程是写者——桥接进程的短暂内存态随切换消亡，不覆盖主进程状态。
   */
  constructor(private readonly directory: string, private readonly readonly = false) {}

  /**
   * 读取快照并区分三种状态：missing（从未写入，首装或全新主机）、corrupt
   * （文件存在但不可解析——可能是半写或损坏）、ok。三者决定恢复方行为：
   * corrupt/missing 都是「未知」——拒绝凭它验证任何重连，且绝不因此删除上游房间。
   */
  async load(): Promise<{ kind: "ok"; snapshot: SfuStateSnapshot } | { kind: "missing" | "corrupt" }> {
    let raw: string;
    const file = join(this.directory, STATE_FILE);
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
      if (parsed?.version !== 1 || !Array.isArray(parsed.rooms)) return { kind: "corrupt" };
      return { kind: "ok", snapshot: parsed };
    } catch {
      console.error("[meeting-sfu] 控制面快照损坏，按未知处理：不收养、不删除上游房间");
      return { kind: "corrupt" };
    }
  }

  /** 写穿：落盘经 writing 链串行合流。失败向调用方传播——由调用方决定让请求失败或告警，不在此静默。 */
  schedule(snapshot: SfuStateSnapshot): void {
    this.pending = snapshot;
    // 浮游调用的拒绝在此吞掉：需要看见失败的路径（serial 收尾）await 自己的 flush()。
    void this.flush().catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.readonly) {
      this.pending = undefined;
      return;
    }
    const snapshot = this.pending;
    if (!snapshot) return this.writing;
    this.pending = undefined;
    const write = this.writing.then(async () => {
      await mkdir(this.directory, { recursive: true });
      // 纠正已有权限：目录可能由早期版本或人工操作以宽权限创建。
      await chmod(this.directory, 0o700);
      const target = join(this.directory, STATE_FILE);
      if (snapshot.rooms.length === 0) {
        // 散会必删：没有进行中会议时磁盘不留控制面状态。删除失败与写失败同罪——
        // 向调用方传播，由 serial 收尾告警，不静默。ENOENT（本就不存在）不算失败。
        await unlink(target).catch((error: NodeJS.ErrnoException) => {
          if (error?.code !== "ENOENT") throw error;
        });
        return;
      }
      const tmp = `${target}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(tmp, target);
      await chmod(target, 0o600);
    });
    this.writing = write.catch(() => undefined);
    return write;
  }
}
