import { describe, expect, it } from "vitest";
import { expandBeacon, RUM_ALLOWED_PAYLOAD_KEYS, rumBeaconSchema, type RumBeacon } from "./rum";

const validBeacon: RumBeacon = {
  v: 1,
  p: "/zh/",
  l: "zh",
  t: "mobile",
  n: "4g",
  m: { LCP: 2400.5, INP: 120, CLS: 0.04, FCP: 1200, TTFB: 380 },
};

describe("rumBeaconSchema", () => {
  it("接受合法 payload", () => {
    expect(rumBeaconSchema.safeParse(validBeacon).success).toBe(true);
  });

  it("隐私：拒绝任何禁止字段（IP/UA/cookie/session/用户标识）", () => {
    const forbidden = [
      { ip: "1.2.3.4" },
      { ua: "Mozilla/5.0" },
      { userAgent: "Mozilla/5.0" },
      { cookie: "x" },
      { session: "abc" },
      { sessionId: "abc" },
      { user: "u1" },
      { userId: "u1" },
      { workspace: "w1" },
      { workspaceId: "w1" },
      { url: "https://www.maplayer.top/zh/?query=secret" },
      { referrer: "https://elsewhere" },
      { country: "CN" }, // 国家码只允许服务端从 cf 补充，客户端不得上报
      { id: "any-id" },
    ];
    for (const extra of forbidden) {
      const result = rumBeaconSchema.safeParse({ ...validBeacon, ...extra });
      expect(result.success, `应拒绝字段 ${Object.keys(extra)[0]}`).toBe(false);
    }
  });

  it("隐私：拒绝 m 内的多余键", () => {
    const result = rumBeaconSchema.safeParse({ ...validBeacon, m: { ...validBeacon.m, custom: 1 } });
    expect(result.success).toBe(false);
  });

  it("隐私：payload 键全集与 RUM_ALLOWED_PAYLOAD_KEYS 一致", () => {
    const keys: string[] = [];
    for (const k of Object.keys(validBeacon)) {
      keys.push(k);
      if (k === "m") for (const mk of Object.keys(validBeacon.m)) keys.push(`m.${mk}`);
    }
    for (const k of keys) {
      expect(RUM_ALLOWED_PAYLOAD_KEYS).toContain(k);
    }
    // 守卫清单之外不得出现新键（schema strict 已保证，双重防御）
    expect(new Set(keys).size).toBeLessThanOrEqual(RUM_ALLOWED_PAYLOAD_KEYS.length);
  });

  it("拒绝负值/超界/超长字段", () => {
    expect(rumBeaconSchema.safeParse({ ...validBeacon, m: { LCP: -1 } }).success).toBe(false);
    expect(rumBeaconSchema.safeParse({ ...validBeacon, p: "x".repeat(121) }).success).toBe(false);
    expect(rumBeaconSchema.safeParse({ ...validBeacon, t: "tablet" }).success).toBe(false);
    expect(rumBeaconSchema.safeParse({ ...validBeacon, v: 2 }).success).toBe(false);
  });
});

describe("expandBeacon", () => {
  it("每个有值的指标展开一行，国家码由服务端补充", () => {
    const rows = expandBeacon(validBeacon, "CN");
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.metric).sort()).toEqual(["CLS", "FCP", "INP", "LCP", "TTFB"]);
    expect(rows[0]).toMatchObject({ country: "CN", path: "/zh/", lang: "zh", device: "mobile", network: "4g" });
    expect(rows.find((r) => r.metric === "LCP")?.value).toBe(2400.5);
  });

  it("缺失指标不产生行", () => {
    const rows = expandBeacon({ ...validBeacon, m: { LCP: 1000 } }, "ZZ");
    expect(rows).toHaveLength(1);
    expect(rows[0].metric).toBe("LCP");
  });
});
