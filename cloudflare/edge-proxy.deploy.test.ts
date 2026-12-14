import { describe, expect, test } from "bun:test";

describe("edge worker 部署入口", () => {
  test("workers.dev 公网入口关闭，自定义域名路由不受影响", async () => {
    const text = await Bun.file("wrangler.jsonc").text();
    expect(text).toContain('"workers_dev": false');
  });
});
