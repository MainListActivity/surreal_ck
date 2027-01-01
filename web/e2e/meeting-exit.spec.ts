import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { build } from "vite";

test.use({ serviceWorkers: "allow" });

test("关闭标签、点击后立即关窗、刷新接管与独立桌面入口", async ({ context }) => {
  const files = new Map<string, string | Uint8Array>();
  const bundle = await build({ configFile: false, logLevel: "error", build: {
    write: false, rollupOptions: { input: { exit: "src/lib/meeting/page-exit.ts", resume: "src/lib/meeting/resume-exit.ts" }, preserveEntrySignatures: "strict",
      output: { entryFileNames: "[name].js" } },
  } });
  for (const part of Array.isArray(bundle) ? bundle : [bundle]) {
    if ("output" in part) for (const f of part.output) files.set("/" + f.fileName, f.type === "asset" ? f.source : f.code);
  }
  const requests: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/rpc") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        requests.push(body);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ result: [{ status: "OK", result: true }] }));
      });
    } else if (files.has(req.url ?? "")) {
      res.setHeader("Content-Type", "text/javascript");
      res.end(files.get(req.url!));
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end(`<button>leave</button><script type="module">
        import { createPageExit, refreshedSeat } from "/exit.js";
        import { cancelExitOnReload } from "/resume.js";
        cancelExitOnReload();
        const exit = createPageExit();
        await exit.prepare();
        const request = {endpoint: location.origin, token:"fixture", db:"test", room:"room", join:"a".repeat(64)};
        const restored = refreshedSeat("scope", "code");
        await exit.bind(request, crypto.randomUUID().replaceAll("-", "").repeat(2), restored);
        document.title = restored ? "restored" : "ready";
        let clicked = false;
        document.querySelector("button").onclick = () => { clicked = true; void exit.leave(request); };
        window.onpagehide = () => { if (!clicked) exit.defer(request, "scope", "code", 3); };
      </script>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error();
    const url = "http://127.0.0.1:" + addr.port;
    const observer = await context.newPage();
    const launcher = await context.newPage();
    const room = await context.newPage();
    await room.goto(url);
    await expect(room).toHaveTitle("ready");
    await room.waitForFunction(async () => (await navigator.serviceWorker.getRegistrations()).some(r => r.active?.state === "activated"));
    await launcher.close();
    await room.reload();
    await expect(room).toHaveTitle("restored");
    const inputs = () => requests.map(body => JSON.parse(body).params[1].input);
    const actions = () => inputs().map(input => input.action);
    await expect.poll(actions).toContain("cancel");
    const [initial, replacement] = inputs().filter(input => input.action === "bind");
    expect(replacement.previous).toBe(initial.page);
    expect(replacement.page).not.toBe(initial.page);
    expect(inputs().find(input => input.action === "cancel").page).toBe(initial.page);
    expect(actions().filter(action => action === "close")).toHaveLength(1);
    await room.close();
    await expect.poll(() => actions().filter(action => action === "close").length).toBe(2);
    expect(inputs().at(-1).page).toBe(replacement.page);
    expect(observer.isClosed()).toBe(false);
    const second = await context.newPage();
    await second.goto(url);
    await expect(second).toHaveTitle("ready");
    await second.getByRole("button").click();
    await second.close();
    await expect.poll(actions).toContain("leave");
    expect(actions().filter(action => action === "close")).toHaveLength(2);
    for (const body of requests) expect(JSON.parse(body)).toMatchObject({
      method: "query", params: ["RETURN fn::meeting_call('page', $input)", { input: { room: "room", join_id: "a".repeat(64) } }],
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
