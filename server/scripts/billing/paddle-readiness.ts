import { parseArgs } from "node:util";
import { RecordId, Surreal } from "surrealdb";
import { z } from "zod";
import { paddleCatalog } from "./paddle-catalog";

const environments = {
  sandbox: { origin: "https://sandbox-api.paddle.com", prefix: "pdl_sdbx_apikey_" },
  production: { origin: "https://api.paddle.com", prefix: "pdl_live_apikey_" },
} as const;
type Environment = keyof typeof environments;
type Check = { check: string; status: "pass" | "fail" | "manual"; detail: string };
type Dependencies = {
  fetcher?: (url: URL, init: RequestInit) => Promise<Response>;
  mapping: (environment: Environment, priceId: string, code: string) => Promise<boolean>;
};

const hostedPrices = paddleCatalog.filter(({ plan_code }) => plan_code === "team" || plan_code === "business")
  .flatMap(({ prices }) => [...prices]);
const hostedCodes = new Set<string>(hostedPrices.map(({ plan_code }) => plan_code));
const priceId = z.string().regex(/^pri_[a-z0-9]{26}$/u);
const publicPriceMap = z.record(z.string().regex(/^[a-z0-9_]+$/u), priceId);
const requiredEvents = [
  "transaction.paid", "transaction.completed",
  "subscription.created", "subscription.updated", "subscription.activated", "subscription.canceled",
  "subscription.past_due", "subscription.paused", "subscription.resumed",
  "adjustment.created", "adjustment.updated",
] as const;
const price = z.object({
  id: priceId,
  custom_data: z.object({ plan_code: z.string().optional() }).nullable(),
});
const subscription = z.object({
  management_urls: z.object({ update_payment_method: z.string().nullable().optional(), cancel: z.string().nullable().optional() }).nullish(),
});
const destination = z.object({
  type: z.enum(["url", "email"]),
  active: z.boolean(),
  destination: z.string(),
  traffic_source: z.enum(["platform", "simulation", "all"]),
  subscribed_events: z.array(z.object({ name: z.string() })),
});

function httpsUrl(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search ? url : null;
}

export async function checkPaddleReadiness(
  config: {
    environment: Environment;
    apiKey?: string;
    webhookSecret?: string;
    publicPriceMap?: string;
    webhookUrl?: string;
    issuer?: string;
  },
  { fetcher = fetch, mapping }: Dependencies,
) {
  const { environment, apiKey } = config;
  const { origin, prefix } = environments[environment];
  const checks: Check[] = [];
  const add = (check: string, status: Check["status"], detail: string) => checks.push({ check, status, detail });
  for (const [name, value] of [["PADDLE_API_KEY", apiKey], ["PADDLE_WEBHOOK_SECRET", config.webhookSecret]] as const) {
    const configured = !!value?.trim();
    add(name, configured ? "pass" : "fail", configured ? "已配置。" : "未配置。");
  }
  let deployedPrices: [string, string][] = [];
  try {
    const parsed = publicPriceMap.safeParse(JSON.parse(config.publicPriceMap ?? ""));
    if (parsed.success) deployedPrices = Object.entries(parsed.data);
  } catch {
    // 价格配置原文可能误含凭证，不输出解析错误。
  }
  add("PUBLIC_PADDLE_PRICE_MAP", deployedPrices.length ? "pass" : "fail", deployedPrices.length
    ? `已读取 ${deployedPrices.length} 条部署价格。` : "未配置有效的价格映射；需要非空的 plan_code → pri_ ID JSON 对象。");
  const webhook = httpsUrl(config.webhookUrl);
  if (webhook?.pathname !== "/api/billing/paddle/webhook") {
    add("webhook-url", "fail", "PADDLE_WEBHOOK_URL 必须是目标环境的 HTTPS /api/billing/paddle/webhook 地址。");
  }

  async function list<T>(path: string, permission: string, item: z.ZodType<T>, all = false): Promise<T[] | null> {
    if (!apiKey?.startsWith(prefix) || apiKey.length === prefix.length) {
      add(permission, "fail", "缺少 PADDLE_API_KEY，或密钥与 --environment 不匹配。");
      return null;
    }
    const url = new URL(path, origin);
    url.searchParams.set("per_page", all ? "100" : "1");
    if (path === "/prices") url.searchParams.set("status", "active");
    const schema = z.object({
      data: z.array(item),
      meta: z.object({ pagination: z.object({ has_more: z.boolean(), next: z.string().nullish() }) }).optional(),
    });
    const rows: T[] = [];
    const seen = new Set<string>();
    const deadline = AbortSignal.timeout(60_000);
    try {
      for (;;) {
        const response = await fetcher(new URL(url), {
          method: "GET", redirect: "error",
          headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1" },
          signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) {
          add(permission, "fail", `读取 ${path} 返回 HTTP ${response.status}；核对环境、密钥及 ${permission} 权限。`);
          return null;
        }
        const page = schema.safeParse(await response.json());
        if (!page.success) break;
        rows.push(...page.data.data);
        const pagination = page.data.meta?.pagination;
        if (!all || pagination?.has_more === false) {
          add(permission, "pass", `可读取 ${path}。`);
          return rows;
        }
        const next = pagination?.next && URL.parse(pagination.next, url.href);
        const cursor = next && next.searchParams.get("after");
        if (!next || next.origin !== origin || next.pathname !== path || next.username || next.password || !cursor || seen.has(cursor)) break;
        seen.add(cursor);
        url.searchParams.set("after", cursor);
      }
      add(permission, "fail", `${path} 响应或分页格式无效。`);
    } catch {
      add(permission, "fail", `无法读取 ${path}；检查网络和 Paddle 服务状态。`);
    }
    return null;
  }

  async function discovery() {
    const issuer = httpsUrl(config.issuer);
    if (!issuer) {
      add("oidc-discovery", "fail", "OIDC_ISSUER 必须是目标 Web 客户端使用的 HTTPS issuer。");
      return;
    }
    const url = new URL(issuer);
    url.pathname = `${url.pathname.replace(/\/$/u, "")}/.well-known/openid-configuration`;
    try {
      const response = await fetcher(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000) });
      const metadata = response.ok ? z.object({ issuer: z.string(), claims_supported: z.array(z.string()).optional() }).safeParse(await response.json()).data : undefined;
      if (metadata && metadata.issuer === config.issuer) {
        add("oidc-discovery", "pass", metadata.claims_supported?.includes("email_verified")
          ? "Discovery 声明支持 email_verified；不代表 Web access token 已获得该声明。"
          : "Discovery 可读，但未声明支持 email_verified；需核对实际 Web access token。");
        return;
      }
    } catch {
      // 不输出上游请求或响应内容。
    }
    add("oidc-discovery", "fail", "无法读取 OIDC discovery，或返回的 issuer 不匹配。");
  }

  const [, prices, subscriptions, settings] = await Promise.all([
    list("/customers", "customer.read", z.object({ id: z.string() })),
    list("/prices", "price.read", price, true),
    list("/subscriptions", "subscription.read", subscription),
    list("/notification-settings", "notification_setting.read", destination, true),
    discovery(),
  ]);
  if (subscriptions?.some(({ management_urls }) => management_urls?.update_payment_method || management_urls?.cancel)) {
    add("customer_portal_session.write", "pass", "只读订阅响应已包含受该权限保护的管理链接；未打开或打印链接。");
  } else {
    add("customer_portal_session.write", "manual", "需人工确认：未从只读响应取得权限证据；在该环境 Developer tools → Authentication 核对当前 API key 的 customer_portal_session.write 权限。");
  }
  add("customer.write", "manual", "需人工确认：在该环境 Developer tools → Authentication 核对当前 API key 的 customer.write 权限；不创建或更新客户。");
  add("web-email-verified", "manual", "需人工确认：使用目标 VITE_OIDC_CLIENT_ID 和已验证邮箱测试账号重新登录，离线确认 Web access token（不是 ID token）包含 email，且 email_verified 为布尔 true。");

  let databaseAvailable = true;
  const mappings = new Map<string, Set<string>>();
  function includeMapping(code: string, id: string) {
    const ids = mappings.get(code) ?? new Set<string>();
    ids.add(id);
    mappings.set(code, ids);
  }
  const activePrices = new Map(prices?.map((entry) => [entry.id, entry.custom_data?.plan_code]));
  const deployed = new Map(deployedPrices);
  for (const [code, id] of deployed) {
    includeMapping(code, id);
    if (prices && activePrices.get(id) !== code) {
      add(`public-price:${code}`, "fail", `${id} 在目标 Paddle 环境中不是此编码的有效价格。`);
    }
  }
  for (const { plan_code: code } of hostedPrices) {
    if (!deployed.has(code)) {
      add(`public-price:${code}`, "fail", "部署价格映射缺少此托管目录编码。");
    }
    for (const [id, priceCode] of activePrices) if (priceCode === code) includeMapping(code, id);
  }
  for (const [code, ids] of mappings) {
    for (const id of ids) {
      if (!databaseAvailable) {
        add(code, "fail", `${id}：_system 不可读，映射未核验。`);
        continue;
      }
      try {
        const matched = await mapping(environment, id, code);
        add(code, matched ? "pass" : "fail", matched
          ? `${id} 已映射到已发布修订。` : `${id} 缺少有效映射；核对价格编码、修订是否存在且已发布，以及托管档位和 max_v4 模板（如适用）。`);
      } catch {
        databaseAvailable = false;
        add(code, "fail", `${id}：无法读取 _system 价格映射；检查连接、权限和迁移版本。`);
      }
    }
  }
  if (settings && webhook?.pathname === "/api/billing/paddle/webhook") {
    const candidates = settings.filter((setting) => setting.active && setting.type === "url" && setting.traffic_source !== "simulation");
    const targets = candidates.filter((setting) => URL.parse(setting.destination)?.pathname === webhook.pathname);
    const target = targets.length === 1 && URL.parse(targets[0]?.destination ?? "")?.href === webhook.href ? targets[0] : undefined;
    if (!target) {
      add("webhook-target", "fail", "未找到唯一、启用且接收平台事件的目标环境 webhook 地址。");
    } else {
      add("webhook-target", "pass", "目标环境 webhook 地址与启用的通知设置一致。");
      const events = new Set(target.subscribed_events.map(({ name }) => name));
      const missing = requiredEvents.filter((event) => !events.has(event));
      if (missing.length) for (const event of missing) add("webhook-event", "fail", `缺少 ${event}。`);
      else add("webhook-event", "pass", "必要的交易、订阅及退款通知均已订阅。");
    }
  }

  return { environment, ready: checks.every(({ status }) => status === "pass"), checks };
}

async function main() {
  const { values } = parseArgs({ options: { environment: { type: "string" } } });
  const environment = values.environment;
  if (environment !== "sandbox" && environment !== "production") throw new Error("invalid environment");
  const db = new Surreal();
  try {
    const report = await checkPaddleReadiness({
      environment, apiKey: process.env.PADDLE_API_KEY, webhookUrl: process.env.PADDLE_WEBHOOK_URL, issuer: process.env.OIDC_ISSUER,
      webhookSecret: process.env.PADDLE_WEBHOOK_SECRET, publicPriceMap: process.env.PUBLIC_PADDLE_PRICE_MAP,
    }, {
      async mapping(environment, priceId, code) {
        if (!db.isConnected) {
          const { SURREAL_URL, SURREAL_ROOT_USER, SURREAL_ROOT_PASS, SURREAL_NS = "main" } = process.env;
          if (!SURREAL_URL || !SURREAL_ROOT_USER || !SURREAL_ROOT_PASS) throw new Error("missing database configuration");
          await db.connect(SURREAL_URL, { authentication: { username: SURREAL_ROOT_USER, password: SURREAL_ROOT_PASS } });
          await db.use({ namespace: SURREAL_NS, database: "_system" });
        }
        if (hostedCodes.has(code)) {
          const [revision] = await db.query<[RecordId | undefined]>(`
            RETURN fn::paddle_hosted_product_revision(
              { environment: $environment, hosted_price_id: $priceId, hosted_price_code: $code },
              quota_plan_revision:max_v4
            );
          `, { environment, priceId, code }).collect();
          return !!revision;
        }
        const [matched] = await db.query<[boolean | undefined]>(`
          SELECT VALUE price_code = $code AND product_revision.published_at != NONE
          FROM ONLY $id;
        `, { id: new RecordId("paddle_hosted_product_price", [environment, priceId]), code }).collect();
        return matched === true;
      },
    });
    console.log(JSON.stringify(report, null, 2));
    console.error(`Paddle ${environment} 就绪检查`);
    for (const { check, status, detail } of report.checks) {
      console.error(`[${{ pass: "通过", fail: "缺口", manual: "需人工确认" }[status]}] ${check}：${detail}`);
    }
    if (!report.ready) process.exitCode = 1;
  } finally {
    await db.close().catch(() => undefined);
  }
}

if (import.meta.main) {
  await main().catch(() => {
    const detail = "无法执行检查；用法：paddle-readiness.ts --environment sandbox|production。";
    console.log(JSON.stringify({ ready: false, checks: [{ check: "invocation", status: "fail", detail }] }));
    console.error(detail);
    process.exitCode = 1;
  });
}
