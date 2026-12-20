/**
 * 主持人端的会议文字记录器：开启转写后为本场会议建档，把轮询到的定稿发言按顺序写入数据库，
 * 写失败的保留在队列里随下次轮询重试；参会人名单变化时同步到记录；结束时补齐结束时间并请求生成纪要。
 */
import type { MeetingNoteKind, MeetingNoteParticipant, UtteranceInput } from "./meeting-notes";

export type RecorderStore = {
  /** 建档或续记；返回记录里已有的参会人，续记时与本次名单合并而不是覆盖。 */
  open(input: { room: string; kind: MeetingNoteKind; title: string; startedAt: Date; participants: MeetingNoteParticipant[] }): Promise<MeetingNoteParticipant[]>;
  save(room: string, segments: readonly UtteranceInput[]): Promise<void>;
  update(room: string, patch: { participants?: MeetingNoteParticipant[]; endedAt?: Date }): Promise<void>;
  minutes(room: string): Promise<void>;
};

export type RecorderOptions = {
  room: string;
  kind: MeetingNoteKind;
  title: string;
  store: RecorderStore;
  /** 保存状态提示；空串表示恢复正常。 */
  onstatus: (code: "" | "saving") => void;
  /** 还有没写入的记录（队列、在途写入、写失败待重试、名单未同步）时为 true，变化时通知。 */
  onpending?: (pending: boolean) => void;
  now?: () => Date;
};

const BATCH = 100;

function keyOf(people: readonly MeetingNoteParticipant[]): string {
  return JSON.stringify([...people].sort((a, b) => a.id.localeCompare(b.id)));
}

export class MeetingNoteRecorder {
  private opened?: Promise<void>;
  private readonly queue: UtteranceInput[] = [];
  private readonly saved = new Set<string>();
  private flushing?: Promise<void>;
  private readonly people = new Map<string, MeetingNoteParticipant>();
  private peopleKey = "";
  private syncedPeople = "";
  private failed = false;
  private finishing = false;
  private writing = false;
  private reportedPending = false;

  constructor(private readonly options: RecorderOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private ensure(): Promise<void> {
    this.opened ??= this.options.store.open({
      room: this.options.room, kind: this.options.kind, title: this.options.title, startedAt: this.now(),
      participants: [...this.people.values()],
    }).then((existing) => {
      const before = keyOf(existing);
      for (const person of existing) if (!this.people.has(person.id)) this.people.set(person.id, person);
      this.peopleKey = keyOf([...this.people.values()]);
      this.syncedPeople = before;
    }, (error: unknown) => {
      this.opened = undefined;
      throw error;
    });
    return this.opened;
  }

  /** 开启转写时调用；失败会在下次 flush 时重试。 */
  start(): void {
    void this.flush();
  }

  /** 登记参会人（含发言人）；名单有变化时随下次 flush 写回。 */
  participants(list: readonly MeetingNoteParticipant[]): void {
    for (const person of list) {
      const known = this.people.get(person.id);
      if (!known || (known.role === "speaker" && person.role !== "speaker") || known.name !== person.name) {
        this.people.set(person.id, known && person.role === "speaker" ? { ...person, role: known.role } : person);
      }
    }
    this.peopleKey = keyOf([...this.people.values()]);
    this.report();
  }

  add(segments: readonly UtteranceInput[]): void {
    for (const segment of segments) {
      const key = `${segment.at}:${segment.seq}`;
      if (this.saved.has(key) || this.queue.some((item) => `${item.at}:${item.seq}` === key)) continue;
      this.queue.push(segment);
      if (segment.speakerId) this.participants([{ id: segment.speakerId, name: segment.speaker, role: "speaker" }]);
    }
    this.report();
    void this.flush();
  }

  get pending(): number {
    return this.queue.length;
  }

  /** 仍有没写入数据库的会议记录：待写发言、在途写入、写失败尚未重试成功、参会人名单未同步或正在收尾。 */
  get unwritten(): boolean {
    return this.queue.length > 0 || this.writing || this.failed || this.finishing
      || (this.peopleKey !== "" && this.peopleKey !== this.syncedPeople);
  }

  private report(): void {
    const pending = this.unwritten;
    if (pending === this.reportedPending) return;
    this.reportedPending = pending;
    this.options.onpending?.(pending);
  }

  /** 把队列写入数据库；并发调用合并为一次。 */
  flush(): Promise<void> {
    this.flushing ??= this.drain().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    this.writing = true;
    this.report();
    try {
      await this.ensure();
      while (this.queue.length) {
        const batch = this.queue.slice(0, BATCH);
        await this.options.store.save(this.options.room, batch);
        this.queue.splice(0, batch.length);
        for (const item of batch) this.saved.add(`${item.at}:${item.seq}`);
      }
      if (this.peopleKey && this.peopleKey !== this.syncedPeople) {
        const key = this.peopleKey;
        await this.options.store.update(this.options.room, { participants: [...this.people.values()] });
        this.syncedPeople = key;
      }
      if (this.failed) this.options.onstatus("");
      this.failed = false;
    } catch {
      this.failed = true;
      this.options.onstatus("saving");
    } finally {
      this.writing = false;
      this.report();
    }
  }

  /** 会议结束或停止转写：写完剩余发言、记下结束时间，再请服务端生成纪要。 */
  async finish(): Promise<"requested" | "empty" | "failed"> {
    this.finishing = true;
    this.report();
    try {
      return await this.complete();
    } finally {
      this.finishing = false;
      this.report();
    }
  }

  private async complete(): Promise<"requested" | "empty" | "failed"> {
    await this.flush();
    if (this.queue.length || !this.opened) return "failed";
    try {
      await this.options.store.update(this.options.room, { endedAt: this.now() });
      await this.options.store.minutes(this.options.room);
      return "requested";
    } catch (error) {
      // 刷新页面后本地没有已存计数，是否有发言以服务端判断为准（409 = 尚无转写文字）。
      return (error as { status?: unknown } | null)?.status === 409 ? "empty" : "failed";
    }
  }
}
