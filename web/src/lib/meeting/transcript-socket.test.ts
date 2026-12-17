import { expect, test } from "bun:test";
import { transcriptStreamUrl } from "./sfu";
import { TranscriptSocket } from "./transcript-socket";

class FakeSocket {
  readyState = 0;
  binaryType = "";
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string | Uint8Array) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("票据换地址、声明槽位、二进制帧带槽位号，服务端错误转给页面", async () => {
  const sockets: FakeSocket[] = [];
  const errors: string[] = [];
  const socket = new TranscriptSocket({
    ticket: async () => "t".repeat(43),
    url: (ticket) => `wss://app.example/stream?ticket=${ticket}`,
    speakers: () => [{ slot: 2, id: "PA_host" }],
    onerror: (message) => errors.push(message),
    onrecover: () => errors.push("recovered"),
    socket: (url) => { const fake = new FakeSocket(url); sockets.push(fake); return fake as unknown as WebSocket; },
  });
  await tick();
  expect(sockets[0]!.url).toContain("ticket=ttt");
  socket.audio(2, new Int16Array([1, 2]));
  expect(sockets[0]!.sent).toHaveLength(0);
  sockets[0]!.open();
  expect(JSON.parse(sockets[0]!.sent[0] as string)).toEqual({ t: "speaker", i: 2, id: "PA_host" });
  socket.start(2);
  socket.audio(2, Int16Array.from([1, -1]));
  socket.end(2);
  expect([...(sockets[0]!.sent[2] as Uint8Array)]).toEqual([2, 1, 0, 255, 255]);
  expect(JSON.parse(sockets[0]!.sent[3] as string)).toEqual({ t: "end", i: 2 });
  sockets[0]!.onmessage?.({ data: JSON.stringify({ t: "error", i: 2, m: "实时转写服务暂不可用" }) });
  sockets[0]!.onmessage?.({ data: JSON.stringify({ t: "error", i: 2, code: "speakerMissing" }) });
  sockets[0]!.onmessage?.({ data: JSON.stringify({ t: "provider", i: 2, p: "google" }) });
  expect(errors).toEqual(["unavailable", "speakerMissing", "recovered"]);
  socket.close();
  expect(sockets[0]!.readyState).toBe(3);
});

test.each([
  ["meeting-transcript-monthly-limit", "monthlyLimit"],
  ["meeting-transcript-trial-ended", "trialEnded"],
  ["meeting-transcript-occupied", "allowanceOccupied"],
  ["meeting-transcript-service-error", "admissionUnavailable"],
  ["meeting-transcript-not-entitled", "admissionNotEntitled"],
  ["meeting-transcript-quota", "quotaExceeded"],
  ["unknown", "quotaExceeded"],
])("4409 识别固定类别 %s；旧版本和未知字段只用通用提示", async (reason, expected) => {
  let transport: FakeSocket | undefined;
  let tickets = 0;
  const errors: string[] = [];
  const socket = new TranscriptSocket({
    ticket: async () => { tickets++; return "ticket"; },
    url: () => "wss://x",
    speakers: () => [],
    onerror: (message) => errors.push(message),
    oninterrupt: () => errors.push("unexpected-retry"),
    socket: (url) => (transport = new FakeSocket(url)) as unknown as WebSocket,
  });
  await tick();
  transport!.onclose?.({ code: 4409, reason });
  await tick();
  expect(errors).toEqual([expected]);
  expect(tickets).toBe(1);
  socket.close();
});

test("票据被拒且属于不可重试原因时停止并提示", async () => {
  const errors: string[] = [];
  let calls = 0;
  new TranscriptSocket({
    ticket: async () => { calls++; throw new Error("实时转写未开启"); },
    url: () => "wss://x",
    speakers: () => [],
    onerror: (message) => errors.push(message),
    fatal: () => true,
  });
  await tick();
  await tick();
  expect(calls).toBe(1);
  expect(errors).toEqual(["inactive"]);
});

test("转写音频流地址跟随 API 基址并换成 ws 协议", () => {
  expect(transcriptStreamUrl("abc", "", "https://l.example/w/x/meeting"))
    .toBe("wss://l.example/api/meeting/sfu/transcription/stream?ticket=abc");
  expect(transcriptStreamUrl("abc", "http://localhost:3000", "http://localhost:5173/"))
    .toBe("ws://localhost:3000/api/meeting/sfu/transcription/stream?ticket=abc");
});
