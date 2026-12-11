// 测试夹具：内存版 LiveKit 上游。进程独立存在，跨越被测服务进程的重启——
// 正如生产上 LiveKit 不随应用进程重启。
import http from "node:http";

const rooms = new Map(); // name -> { participants: Map(identity -> {identity, name, metadata, canPublish}) }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  const body = await new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => data += chunk);
    req.on("end", () => resolve(data ? JSON.parse(data) : {}));
  });
  const send = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value ?? {}));
  };
  if (req.method === "POST" && parts[0] === "rooms" && parts.length === 1) {
    rooms.set(body.name, { participants: new Map() });
    return send(200, { name: body.name });
  }
  if (req.method === "GET" && parts[0] === "rooms" && parts.length === 1) {
    return send(200, { rooms: [...rooms.keys()] });
  }
  if (req.method === "DELETE" && parts[0] === "rooms" && parts.length === 2) {
    rooms.delete(parts[1]);
    return send(200, {});
  }
  const room = rooms.get(parts[1]);
  if (!room) return send(404, {});
  if (req.method === "POST" && parts[2] === "participants" && parts.length === 3) {
    room.participants.set(body.identity, {
      identity: body.identity, name: body.name ?? "", metadata: body.metadata ?? "",
      canPublish: body.canPublish !== false,
    });
    return send(200, {});
  }
  if (req.method === "GET" && parts[2] === "participants" && parts.length === 3) {
    return send(200, { participants: [...room.participants.values()] });
  }
  if (req.method === "DELETE" && parts[2] === "participants" && parts.length === 4) {
    room.participants.delete(parts[3]);
    return send(200, {});
  }
  send(404, {});
});

const port = Number(process.env.FAKE_LIVEKIT_PORT ?? 18790);
server.listen(port, "127.0.0.1", () => console.log(`fake-livekit listening ${port}`));
