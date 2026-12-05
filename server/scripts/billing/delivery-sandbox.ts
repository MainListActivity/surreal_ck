import { createHash, createHmac, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Hono, type MiddlewareHandler } from "hono";
import { Surreal } from "surrealdb";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { createPaddleEventStore } from "../../src/billing/paddle-store";
import { ensureSystemSchema } from "../../src/db/system-schema";
import { DeliveryOrderStore } from "../../src/delivery/order-store";
import { HttpError } from "../../src/http-error";
import type { AppBindings } from "../../src/hono-types";
import { createDeliveryOrderRoutes } from "../../src/routes/delivery-orders";
import { createPaddleWebhookRoutes, PADDLE_WEBHOOK_PATH } from "../../src/routes/paddle-webhook";

const namespace = "delivery_dry_run";
const loopback = "127.0.0.1";
const username = "delivery-fixture";

async function serveSandbox() {
  const token = process.env.DELIVERY_DRY_RUN_TOKEN;
  const readyFile = process.env.DELIVERY_DRY_RUN_READY_FILE;
  if (!token || !/^[a-f0-9]{64}$/u.test(token) || !readyFile) throw new Error("沙箱握手配置缺失");
  const binary = process.env.SURREAL_BINARY ?? "surreal";
  const binaryEnv = { PATH: process.env.PATH, LC_ALL: "C" };
  const version = Bun.spawnSync([binary, "version"], { env: binaryEnv, stderr: "ignore" });
  if (!version.success || !version.stdout.toString().includes("-native-quota.")) {
    throw new Error("需要公司 SurrealDB fork，设置 SURREAL_BINARY 或将其加入 PATH");
  }

  const reservation = Bun.serve({ hostname: loopback, port: 0, fetch: () => new Response(null, { status: 404 }) });
  const bind = reservation.url.host;
  await reservation.stop(true);
  const password = randomBytes(32).toString("hex");
  const fork = Bun.spawn([binary, "start", "--bind", bind, "--log", "none", "--no-banner", "memory"], {
    env: { ...binaryEnv, SURREAL_USER: username, SURREAL_PASS: password },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  const db = new Surreal();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100 && fork.exitCode === null; attempt++) {
      ready = await fetch("http://" + bind + "/health", { signal: AbortSignal.timeout(300) })
        .then(res => res.ok, () => false);
      if (ready) break;
      await Bun.sleep(50);
    }
    if (!ready || fork.exitCode !== null) throw new Error("沙箱内存数据库未就绪");
    await db.connect("ws://" + bind + "/rpc", { authentication: { username, password } });
    await db.query("DEFINE NAMESPACE IF NOT EXISTS delivery_dry_run;");
    await db.use({ namespace });
    await ensureSystemSchema(db, { namespace });

    const secret = randomBytes(32).toString("hex");
    const webhook = createPaddleWebhookRoutes({
      environment: "sandbox", secret, persist: createPaddleEventStore(async () => db),
      recordOutcome: () => {}, requestBillingCountry: () => {},
    });
    const requireUser: MiddlewareHandler<AppBindings> = async (c, next) => {
      if (c.req.header("Authorization") !== "Bearer " + token) return c.body(null, 401);
      c.set("user", { subject: "delivery-fixture", rawToken: "", raw: { sub: "delivery-fixture" } });
      await next();
    };
    const app = new Hono<AppBindings>().route("/", createDeliveryOrderRoutes({
      store: new DeliveryOrderStore("sandbox", async () => db),
      uploadUrl: "https://delivery-sandbox.example.test",
      controlTokenSha256: createHash("sha256").update(token).digest("hex"),
      requireUser: () => requireUser,
    }));
    app.onError((error, c) => error instanceof HttpError ? c.body(null, error.status) : c.body(null, 500));
    app.post("/fixtures/pay/:id", requireUser, async (c) => {
      const id = paddleTransactionId.safeParse(c.req.param("id")).data;
      if (!id) return c.body(null, 400);
      const now = new Date();
      const body = JSON.stringify({
        event_id: "evt_" + id, event_type: "transaction.completed", occurred_at: now.toISOString(), notification_id: "ntf_" + id,
        data: {
          id, status: "completed", customer_id: "ctm_" + "a".repeat(26), currency_code: "USD",
          items: [{ quantity: 1, price: { billing_cycle: null, custom_data: { plan_code: "pc_license_usd" } } }],
          custom_data: { plan_code: "pc_license_usd", terms_version: "delivery-fixture" },
          details: { totals: { total: "990000", tax: "0", fee: null } },
          address: { country_code: "US" },
        },
      });
      const timestamp = Math.floor(now.getTime() / 1000);
      const digest = createHmac("sha256", secret).update(String(timestamp) + ":" + body).digest("hex");
      return webhook.request(PADDLE_WEBHOOK_PATH, {
        method: "POST", headers: { "Paddle-Signature": "ts=" + timestamp + ";h1=" + digest, "Content-Type": "application/json" }, body,
      });
    });
    const server = Bun.serve({ hostname: loopback, port: 0, fetch: app.fetch });
    try {
      await writeFile(readyFile, server.url.origin + "\n", { flag: "wx", mode: 0o600 });
      // 启动方关闭管道或退出时回收沙箱，不依赖固定端口或外部进程管理器。
      await Bun.stdin.text();
    } finally {
      await server.stop(true);
    }
  } finally {
    try {
      await db.close();
    } finally {
      fork.kill("SIGKILL");
      await fork.exited;
    }
  }
}

try {
  await serveSandbox();
} catch {
  console.error("交付沙箱启动或执行失败，请核对公司 SurrealDB fork 和本机回环地址。");
  process.exitCode = 1;
}
