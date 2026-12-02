/**
 * 会议实时转写的两家直连提供方，均为服务端到服务端的 WebSocket 流式转写，密钥只在服务端：
 * - OpenAI Realtime 转写会话（`?intent=transcription`，默认模型 gpt-live-transcribe，24kHz PCM，
 *   不带服务端 VAD，由我们在一句话结束时 commit）；
 * - Google Vertex AI Live API（默认模型 gemini-3.5-transcribe-live，16kHz PCM，服务账号 OAuth）。
 * 输入统一为 16kHz 单声道 16 位 PCM；会话级故障通过 fail() 报给上层做故障转移。
 */
import { importPKCS8, SignJWT } from "jose";
import { cleanTranscriptText } from "./transcription";

export const STREAM_SAMPLE_RATE = 16_000;

export type ProviderFailure = {
  provider: string;
  reason: string;
  /** 鉴权、额度或计费类故障：较长时间不再尝试该提供方。 */
  long: boolean;
  /** 计划内轮换（如 Google 连接到时 goAway）：不计为故障，换新连接即可。 */
  rotate?: boolean;
};

export type TranscribeEvents = {
  partial(text: string): void;
  final(text: string): void;
  fail(failure: ProviderFailure): void;
};

export interface ProviderSession {
  append(pcm: Int16Array): void;
  /** 一句话结束。 */
  end(): void;
  close(): void;
}

export interface TranscribeProvider {
  readonly name: string;
  open(events: TranscribeEvents): ProviderSession;
}

/** 便于测试替换的最小 WebSocket 面。 */
export type SocketLike = {
  readonly readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
};
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike;

export const bunSocket: SocketFactory = (url, headers) =>
  // Bun 的 WebSocket 客户端支持在握手时带请求头（浏览器不支持，这里只在服务端用）。
  new WebSocket(url, { headers } as unknown as string[]) as unknown as SocketLike;

const OPEN = 1;
const LONG_FAILURE = /quota|insufficient|billing|rate.?limit|exhaust|invalid.?api.?key|unauthori[sz]ed|authenticat|permission|forbidden|denied|40[13]|429/iu;

function base64(pcm: Int16Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

function messageText(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return undefined;
}

function parse(data: unknown): Record<string, unknown> | undefined {
  const text = messageText(data);
  if (text === undefined) return;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** 16kHz → 24kHz（3:2）线性插值。 */
export function upsampleTo24k(input: Int16Array): Int16Array {
  const length = Math.floor((input.length * 3) / 2);
  const output = new Int16Array(length);
  for (let index = 0; index < length; index++) {
    const position = (index * 2) / 3;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const weight = position - left;
    output[index] = Math.round((input[left] ?? 0) * (1 - weight) + (input[right] ?? 0) * weight);
  }
  return output;
}

/** 连上之前的消息先排队，失败只报一次；close() 后不再上报。 */
abstract class SocketSession implements ProviderSession {
  protected socket?: SocketLike;
  protected ready = false;
  private queue: string[] = [];
  private closed = false;
  private failed = false;

  constructor(readonly provider: string, protected readonly events: TranscribeEvents) {}

  protected attach(socket: SocketLike): void {
    if (this.closed) {
      socket.close(1000);
      return;
    }
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onmessage = ({ data }) => {
      const message = parse(data);
      if (message) this.receive(message);
    };
    socket.onerror = () => this.fail("连接错误");
    socket.onclose = ({ code, reason }) => this.fail(`连接关闭 ${code}${reason ? ` ${reason.slice(0, 120)}` : ""}`);
  }

  protected markReady(): void {
    this.ready = true;
    const queued = this.queue;
    this.queue = [];
    for (const message of queued) this.socket?.send(message);
  }

  protected send(message: unknown, priority = false): void {
    if (this.closed || this.failed) return;
    const text = JSON.stringify(message);
    if (priority && this.socket?.readyState === OPEN) this.socket.send(text);
    else if (this.ready && this.socket?.readyState === OPEN) this.socket.send(text);
    else if (this.queue.length < 2_000) this.queue.push(text);
  }

  protected fail(reason: string, options: { long?: boolean; rotate?: boolean } = {}): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.shutdown();
    this.events.fail({ provider: this.provider, reason, long: options.long ?? LONG_FAILURE.test(reason), rotate: options.rotate });
  }

  private shutdown(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    if (socket.readyState <= OPEN) socket.close(1000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.shutdown();
  }

  abstract append(pcm: Int16Array): void;
  abstract end(): void;
  protected abstract receive(message: Record<string, unknown>): void;
}

export type OpenAiConfig = { apiKey: string; model: string; language?: string; url?: string };

/** OpenAI 不接受 zh-CN 这种大写区域写法，转成其文档列出的 zh-cn。 */
function openAiLanguage(language: string | undefined): string[] | undefined {
  if (!language) return;
  return [language.toLowerCase()];
}

class OpenAiSession extends SocketSession {
  private readonly partials = new Map<string, string>();
  private pendingAudio = false;

  constructor(config: OpenAiConfig, events: TranscribeEvents, socketFactory: SocketFactory) {
    super("openai", events);
    let socket: SocketLike;
    try {
      socket = socketFactory(config.url ?? "wss://api.openai.com/v1/realtime?intent=transcription", {
        Authorization: `Bearer ${config.apiKey}`,
      });
    } catch {
      queueMicrotask(() => this.fail("无法建立连接"));
      return;
    }
    this.attach(socket);
    const languages = openAiLanguage(config.language);
    socket.onopen = () => {
      this.send({
        type: "session.update",
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24_000 },
              transcription: { model: config.model, ...(languages ? { languages } : {}), delay: "low" },
              turn_detection: null,
            },
          },
        },
      }, true);
      this.markReady();
    };
  }

  append(pcm: Int16Array): void {
    if (!pcm.length) return;
    this.pendingAudio = true;
    this.send({ type: "input_audio_buffer.append", audio: base64(upsampleTo24k(pcm)) });
  }

  end(): void {
    if (!this.pendingAudio) return;
    this.pendingAudio = false;
    this.send({ type: "input_audio_buffer.commit" });
  }

  protected receive(message: Record<string, unknown>): void {
    const type = message.type;
    const item = typeof message.item_id === "string" ? message.item_id : "";
    if (type === "conversation.item.input_audio_transcription.delta" && typeof message.delta === "string") {
      const text = (this.partials.get(item) ?? "") + message.delta;
      this.partials.set(item, text);
      this.events.partial(text);
    } else if (type === "conversation.item.input_audio_transcription.completed") {
      this.partials.delete(item);
      this.events.final(cleanTranscriptText(message.transcript));
    } else if (type === "conversation.item.input_audio_transcription.failed") {
      this.partials.delete(item);
      const error = field(message, "error");
      this.fail(`转写失败 ${String(field(error, "code") ?? field(error, "type") ?? "")}`.trim());
    } else if (type === "error") {
      const error = field(message, "error");
      const code = String(field(error, "code") ?? "");
      // 一句话太短时 commit 会被拒，属于正常情况，不算会话故障。
      if (/commit_empty|buffer_too_small/iu.test(code)) return;
      this.fail(`${code || String(field(error, "type") ?? "error")}`);
    }
  }
}

export function openAiProvider(config: OpenAiConfig, socketFactory: SocketFactory = bunSocket): TranscribeProvider {
  return { name: "openai", open: (events) => new OpenAiSession(config, events, socketFactory) };
}

export type GoogleServiceAccount = { client_email: string; private_key: string; project_id: string; token_uri?: string; private_key_id?: string };

/**
 * 服务账号 JSON 可以原样或 base64 编码后放进环境变量。部署链路写 server.env 时会改写反斜杠转义，
 * 私钥里的换行转义可能被破坏，生产应使用 base64（`jq -c . key.json | base64`）。
 */
export function parseServiceAccount(raw: string | undefined): GoogleServiceAccount | undefined {
  const text = raw?.trim();
  if (!text) return;
  const json = text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8");
  try {
    const value = JSON.parse(json) as Partial<GoogleServiceAccount>;
    if (typeof value.client_email !== "string" || typeof value.private_key !== "string" || typeof value.project_id !== "string") return;
    return {
      client_email: value.client_email, private_key: value.private_key.replace(/\\n/g, "\n"), project_id: value.project_id,
      token_uri: typeof value.token_uri === "string" ? value.token_uri : undefined,
      private_key_id: typeof value.private_key_id === "string" ? value.private_key_id : undefined,
    };
  } catch {
    return;
  }
}

export type AccessTokenSource = () => Promise<string>;
type TokenFetch = (input: string, init: RequestInit) => Promise<Response>;

/** 服务账号 JWT 换 OAuth access token，缓存到过期前 5 分钟。 */
export function serviceAccountToken(account: GoogleServiceAccount, fetcher: TokenFetch = fetch, now = Date.now): AccessTokenSource {
  let cached: { token: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  const tokenUri = account.token_uri ?? "https://oauth2.googleapis.com/token";
  return async () => {
    if (cached && cached.until > now()) return cached.token;
    pending ??= (async () => {
      try {
        const key = await importPKCS8(account.private_key, "RS256");
        const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
          .setProtectedHeader({ alg: "RS256", typ: "JWT", ...(account.private_key_id ? { kid: account.private_key_id } : {}) })
          .setIssuer(account.client_email)
          .setSubject(account.client_email)
          .setAudience(tokenUri)
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(key);
        const response = await fetcher(tokenUri, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
          signal: AbortSignal.timeout(10_000),
        });
        const body = await response.json().catch(() => undefined) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } | undefined;
        if (!response.ok || typeof body?.access_token !== "string") {
          const detail = [body?.error, body?.error_description].filter((item) => typeof item === "string").join(" ").slice(0, 160);
          throw new Error(`token ${response.status}${detail ? ` ${detail}` : ""}`);
        }
        const seconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
        cached = { token: body.access_token, until: now() + Math.max(60, seconds - 300) * 1000 };
        return cached.token;
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  };
}

export type GoogleConfig = { project: string; location: string; model: string; language?: string; token: AccessTokenSource; url?: string };

export function vertexLiveUrl(location: string): string {
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return `wss://${host}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`;
}

/** 句末没有 turnComplete 时多久把已收文字定稿（Live API 在静音结尾时可能不再回消息）。 */
const GOOGLE_SETTLE_MS = 3_000;
/** 句末后迟迟没收到文字时额外再等的次数，之后按空句定稿，避免被误判为故障。 */
const GOOGLE_SETTLE_RETRIES = 2;

class GoogleSession extends SocketSession {
  private text = "";
  private settle?: ReturnType<typeof setTimeout>;
  /** 已结束但尚未定稿的语句数；下一句紧接着开口也不能取消上一句的定稿。 */
  private ends = 0;
  private retries = 0;

  constructor(config: GoogleConfig, events: TranscribeEvents, socketFactory: SocketFactory) {
    super("google", events);
    void config.token().then((token) => {
      let socket: SocketLike;
      try {
        socket = socketFactory(config.url ?? vertexLiveUrl(config.location), { Authorization: `Bearer ${token}` });
      } catch {
        this.fail("无法建立连接");
        return;
      }
      this.attach(socket);
      socket.onopen = () => this.send({
        setup: {
          model: `projects/${config.project}/locations/${config.location}/publishers/google/models/${config.model}`,
          generationConfig: { responseModalities: ["TEXT"] },
          inputAudioTranscription: config.language ? { languageCodes: [config.language] } : {},
        },
      }, true);
    }, (error: unknown) => this.fail(`鉴权失败 ${error instanceof Error ? error.message : ""}`.trim(), { long: true }));
  }

  append(pcm: Int16Array): void {
    if (!pcm.length) return;
    this.send({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${STREAM_SAMPLE_RATE}`, data: base64(pcm) } } });
  }

  end(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
    this.ends += 1;
    this.arm();
  }

  private arm(): void {
    if (this.settle) return;
    this.settle = setTimeout(() => {
      this.settle = undefined;
      if (!cleanTranscriptText(this.text) && this.retries < GOOGLE_SETTLE_RETRIES) {
        this.retries += 1;
        this.arm();
        return;
      }
      this.flush(true);
    }, GOOGLE_SETTLE_MS);
  }

  /** 定稿已收文字；由句末计时触发时即使没有文字也回一个空定稿，表示这一句已处理完。 */
  private flush(timed = false): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = undefined;
    this.retries = 0;
    const text = cleanTranscriptText(this.text);
    this.text = "";
    if (this.ends > 0) this.ends -= 1;
    if (text || timed) this.events.final(text);
    if (this.ends > 0) this.arm();
  }

  protected receive(message: Record<string, unknown>): void {
    if ("setupComplete" in message) {
      this.markReady();
      return;
    }
    if ("goAway" in message) {
      this.flush();
      this.fail("连接到期轮换", { rotate: true, long: false });
      return;
    }
    const content = field(message, "serverContent");
    const final = field(content, "inputTranscription") ?? field(message, "inputTranscription");
    const finalText = field(final, "text");
    if (typeof finalText === "string" && finalText) {
      this.text += finalText;
      this.events.partial(this.text);
    }
    const interim = field(field(content, "interimInputTranscription"), "text");
    if (typeof interim === "string" && interim) this.events.partial(this.text + interim);
    if (field(final, "finished") === true || field(content, "turnComplete") === true) this.flush();
  }

  override close(): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = undefined;
    super.close();
  }
}

export function googleProvider(config: GoogleConfig, socketFactory: SocketFactory = bunSocket): TranscribeProvider {
  return { name: "google", open: (events) => new GoogleSession(config, events, socketFactory) };
}
