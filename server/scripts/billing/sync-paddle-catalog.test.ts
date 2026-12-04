import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { syncPaddleCatalog } from "./sync-paddle-catalog";

const sandboxEnv = { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: "pdl_sdbx_apikey_mock" };
const liveEnv = { PADDLE_ENVIRONMENT: "live", PADDLE_API_KEY: "pdl_live_apikey_mock" };
type Collection = "products" | "prices";

interface Entity extends Record<string, unknown> {
  id: string;
  status: "active" | "archived";
  custom_data: { plan_code?: string; [key: string]: unknown } | null;
}

function idFor(collection: Collection, index: number) {
  return `${collection === "products" ? "pro" : "pri"}_${String(index).padStart(26, "0")}`;
}

function mockPaddle(pageSize = 200) {
  const products: Entity[] = [];
  const prices: Entity[] = [];
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const reports: string[] = [];

  async function fetcher(url: URL, init: RequestInit): Promise<Response> {
    const [, collection, id] = url.pathname.split("/");
    expect(url.origin).toBe("https://sandbox-api.paddle.com");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${sandboxEnv.PADDLE_API_KEY}`);
    expect(new Headers(init.headers).get("Paddle-Version")).toBe("1");
    expect(init.redirect).toBe("error");
    const method = init.method ?? "GET";
    if (collection !== "products" && collection !== "prices") throw new Error("unexpected collection");
    const entities = collection === "products" ? products : prices;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });

    if (method === "GET") {
      expect(url.searchParams.get("status")).toBe("active,archived");
      const start = entities.findIndex((entity) => entity.id === url.searchParams.get("after")) + 1;
      const data = entities.slice(start, start + pageSize);
      const next = new URL(url);
      next.searchParams.set("after", data.at(-1)?.id ?? "");
      return Response.json({ data, meta: { pagination: { has_more: start + pageSize < entities.length, next: next.href } } });
    }

    if (typeof body !== "object" || body === null) throw new Error("expected JSON object");
    if (method === "POST") {
      const data: Entity = {
        id: idFor(collection, entities.length + 1),
        status: "active",
        custom_data: null,
        ...body,
      };
      entities.push(data);
      return Response.json({ data }, { status: 201 });
    }
    if (method === "PATCH") {
      const entity = entities.find((item) => item.id === id);
      if (!entity || "product_id" in body) throw new Error("unexpected patch");
      return Response.json({ data: Object.assign(entity, body) });
    }
    throw new Error("unexpected method");
  }

  const sync = (apply?: boolean) => syncPaddleCatalog({
    apply,
    env: sandboxEnv,
    fetcher,
    report: (line) => reports.push(line),
  });
  return { products, prices, calls, reports, sync };
}

test("默认 dry-run，遍历两类实体的分页并报告计划与额外条目", async () => {
  const { products, prices, calls, reports, sync } = mockPaddle(1);
  const productId = idFor("products", 2);
  const priceId = idFor("prices", 2);
  products.push(
    { id: idFor("products", 1), status: "active", custom_data: null },
    { id: productId, status: "archived", custom_data: { plan_code: "pc_license" } },
  );
  prices.push(
    { id: idFor("prices", 1), product_id: idFor("products", 1), status: "active", custom_data: { plan_code: "old_price" } },
    { id: priceId, product_id: productId, status: "active", custom_data: { plan_code: "pc_license_usd" } },
  );

  const mapping = await sync();

  expect(calls.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
  expect(mapping.pc_license).toEqual({ product_id: productId });
  expect(mapping.pc_license_usd).toEqual({ product_id: productId, price_id: priceId });
  expect(mapping.pc_license_cny).toEqual({ product_id: productId, price_id: null });
  expect(mapping.team_usd_annual).toEqual({ product_id: null, price_id: null });
  expect(reports.join("\n")).toContain("Paddle sandbox dry-run");
  expect(reports.join("\n")).toContain("product pc_license update");
  expect(reports.join("\n")).toContain("price team_usd_annual create");
  expect(reports).toContain(`extra product ${idFor("products", 1)}`);
  expect(reports).toContain(`extra price ${idFor("prices", 1)}`);
});

test("apply 创建并映射商品和价格，第二次 apply 无写入", async () => {
  const { products, prices, calls, sync } = mockPaddle();
  const first = await sync(true);

  expect(products).toHaveLength(7);
  expect(prices).toHaveLength(19);
  expect(first.pc_license!.product_id).toStartWith("pro_");
  expect(first.pc_license_usd).toEqual({ product_id: first.pc_license!.product_id, price_id: idFor("prices", 1) });
  const consulting = products.find((item) => item.custom_data?.plan_code === "consulting_hours");
  ok(consulting, "应创建预付咨询与定制工时包");
  expect(consulting.tax_category).toBe("professional-services");
  expect(first.consulting_hours).toEqual({ product_id: consulting.id });
  for (const code of ["consulting_10h_usd", "consulting_10h_eur", "consulting_10h_cny"]) {
    const saved = prices.find((item) => item.custom_data?.plan_code === code);
    ok(saved, `应创建价格 ${code}`);
    expect(saved).toMatchObject({ product_id: consulting.id, quantity: { minimum: 1, maximum: 100 } });
    expect(first[code]).toEqual({ product_id: consulting.id, price_id: saved.id });
  }
  expect(prices.find((item) => item.custom_data?.plan_code === "team_usd_annual")).toMatchObject({
    unit_price: { amount: "46800", currency_code: "USD" },
    billing_cycle: { interval: "year", frequency: 1 },
    quantity: { minimum: 3, maximum: 100 },
    tax_mode: "external",
  });
  expect(prices.find((item) => item.custom_data?.plan_code === "pc_support_cny_once")).toMatchObject({
    unit_price: { amount: "598000", currency_code: "CNY" },
    billing_cycle: null,
    tax_mode: "internal",
  });

  calls.length = 0;
  const second = await sync(true);

  expect(second).toEqual(first);
  expect(calls.map(({ method }) => method)).toEqual(["GET", "GET"]);
});

test("用 PATCH 更新已存在的商品与价格，只发送变化的字段", async () => {
  const { products, prices, calls, sync } = mockPaddle();
  const original = await sync(true);
  const product = products[0]!;
  const price = prices[0]!;
  product.name = "Old license name";
  product.status = "archived";
  product.custom_data = { plan_code: "pc_license", operator_note: "keep" };
  price.unit_price = { amount: "610000", currency_code: "USD" };
  price.quantity = { maximum: 1, minimum: 1 };
  calls.length = 0;

  expect(await sync(true)).toEqual(original);
  expect(calls.filter(({ method }) => method !== "GET")).toEqual([
    {
      method: "PATCH",
      path: `/products/${product.id}`,
      body: { name: "Jiji Workspace Private Cloud License", status: "active" },
    },
    {
      method: "PATCH",
      path: `/prices/${price.id}`,
      body: { unit_price: { currency_code: "USD", amount: "690000" } },
    },
  ]);
  expect(product.custom_data.operator_note).toBe("keep");
});

test.each([
  { ...sandboxEnv, PADDLE_API_KEY: liveEnv.PADDLE_API_KEY },
  { ...liveEnv, PADDLE_API_KEY: sandboxEnv.PADDLE_API_KEY },
])("在发出请求前拒绝环境与 key 前缀不一致", async (env) => {
  let requests = 0;
  await expect(syncPaddleCatalog({
    env,
    apply: true,
    fetcher: async () => {
      requests++;
      return Response.json({});
    },
  })).rejects.toThrow("PADDLE_API_KEY 与");
  expect(requests).toBe(0);
});

test("live 模式使用 live API，默认仍为只读", async () => {
  const requests: string[] = [];
  await syncPaddleCatalog({
    env: liveEnv,
    report: () => {},
    fetcher: async (url, init) => {
      expect(url.origin).toBe("https://api.paddle.com");
      expect(init.method).toBe("GET");
      requests.push(url.pathname);
      return Response.json({ data: [], meta: { pagination: { has_more: false } } });
    },
  });
  expect(requests).toEqual(["/products", "/prices"]);
});

test("发现重复的 plan_code 时在写入前退出", async () => {
  const { products, calls, sync } = mockPaddle(1);
  products.push(
    { id: idFor("products", 1), status: "active", custom_data: { plan_code: "pc_license" } },
    { id: idFor("products", 2), status: "archived", custom_data: { plan_code: "pc_license" } },
  );
  await expect(sync(true)).rejects.toThrow("plan_code pc_license 重复");
  expect(calls.every(({ method }) => method === "GET")).toBe(true);
});

test("已标记的价格关联到其他商品时在写入前退出", async () => {
  const { prices, calls, sync } = mockPaddle();
  prices.push({
    id: idFor("prices", 1),
    product_id: idFor("products", 2),
    status: "active",
    custom_data: { plan_code: "team_usd_annual" },
  });
  await expect(sync(true)).rejects.toThrow("所属商品与目录中的 team 不一致");
  expect(calls.map(({ method }) => method)).toEqual(["GET", "GET"]);
});

test("拒绝会将凭证发送到其他环境的分页链接", async () => {
  const paths: string[] = [];
  await expect(syncPaddleCatalog({
    env: sandboxEnv,
    report: () => {},
    fetcher: async (url) => {
      expect(url.origin).toBe("https://sandbox-api.paddle.com");
      paths.push(url.pathname);
      return Response.json({
        data: [],
        meta: { pagination: { has_more: true, next: `https://api.paddle.com${url.pathname}` } },
      });
    },
  })).rejects.toThrow("无效或重复的分页链接");
  expect(paths).toEqual(["/products", "/prices"]);
});
