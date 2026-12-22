import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import config, { browserZodJitless, hostedWebRuntimeConfig } from "../vite.config";

type ProxyEntry = { target: string; ws?: boolean; changeOrigin?: boolean };

describe("D2-01 vite.config SPA 骨架", () => {
  test("root 指向 web/ 自身（不是 Electrobun 残余的 src/renderer）", () => {
    expect(config.root).toBeUndefined();
  });

  test("base 是 SPA 根路径", () => {
    expect(config.base ?? "/").toBe("/");
  });

  test("读取仓库根 .env，承接根级 VITE_OIDC_* 配置", () => {
    expect(config.envDir).toBe("..");
  });

  test("dev server 把 /api 代理到本地后端 8080", () => {
    const proxy = config.server?.proxy as Record<string, ProxyEntry> | undefined;
    expect(proxy).toBeDefined();
    expect(proxy!["/api"]).toBeDefined();
    expect(proxy!["/api"].target).toBe("http://localhost:8080");
    expect(proxy!["/api"].changeOrigin).toBe(true);
  });

  test("dev server 也通过 /api 代理 Mastra chat stream 的 WebSocket upgrade", () => {
    const proxy = config.server?.proxy as Record<string, ProxyEntry> | undefined;
    expect(proxy!["/api"].ws).toBe(true);
  });

  test("dev server 把 /ws 代理到本地后端 8080 并开启 ws", () => {
    const proxy = config.server?.proxy as Record<string, ProxyEntry> | undefined;
    expect(proxy!["/ws"]).toBeDefined();
    expect(proxy!["/ws"].target).toBe("ws://localhost:8080");
    expect(proxy!["/ws"].ws).toBe(true);
  });

  test("build.outDir 落在 web/dist", () => {
    expect(config.build?.outDir ?? "dist").toBe("dist");
  });

  test("构建包含主 SPA、轻量 auth embed 和独立申报入口", () => {
    const input = config.build?.rollupOptions?.input as Record<string, string>;
    expect(Object.keys(input).sort()).toEqual(["authEmbed", "claims", "main"]);
    expect(input.authEmbed).toContain("auth/embed.html");
    expect(input.claims).toContain("claims-start.html");
  });

  test("dev dependency scan 只从已知 HTML 入口开始，避免扫到 web/legacy", () => {
    expect(config.optimizeDeps?.entries).toEqual(["index.html", "claims-start.html"]);
  });
});

// Verifies the same public values that were previously passed separately to each client.
test("hosted HTML uses the existing public Vite values verbatim (credentials never copied)", () => {
  const vars = {
    VITE_API_BASE_URL: "https://app.example.test/",
    VITE_SURREAL_URL: "wss://db.example.test/rpc",
    VITE_OIDC_ISSUER: "https://idp.example.test/t/ck",
    VITE_OIDC_CLIENT_ID: "public-client", VITE_OIDC_AUDIENCE: "existing-audience",
    VITE_OIDC_REDIRECT_URI: "https://app.example.test/auth/callback",
    VITE_MEETING_STREAM_ORIGIN: "wss://media.example.test",
    VITE_TURNSTILE_SITEKEY: "fixture-sitekey",
    OIDC_CLIENT_SECRET: "fixture-server-only", VITE_UNEXPECTED_SECRET: "fixture-extra-value",
  };
  const runtime = hostedWebRuntimeConfig(vars)!;
  expect(runtime).toMatchObject({
    schemaVersion: 1, mode: "hosted", apiBaseUrl: vars.VITE_API_BASE_URL,
    surrealUrl: vars.VITE_SURREAL_URL, meetingStreamOrigin: vars.VITE_MEETING_STREAM_ORIGIN, turnstileSiteKey: vars.VITE_TURNSTILE_SITEKEY,
    oidc: { issuer: vars.VITE_OIDC_ISSUER, clientId: vars.VITE_OIDC_CLIENT_ID, audience: vars.VITE_OIDC_AUDIENCE, redirectUri: vars.VITE_OIDC_REDIRECT_URI },
    hosted: { appOrigin: "https://l.maplayer.top", checkoutOrigin: "https://www.maplayer.top" },
  });
  expect(JSON.stringify(runtime)).not.toMatch(/fixture-server-only|fixture-extra-value/u);
  expect(hostedWebRuntimeConfig({ ...vars, VITE_OIDC_ISSUER: "" })).toBeUndefined();
  expect(config.envPrefix).toEqual([]);
});


for (const [entry, valid] of [["zod", true], ["zod/mini", false]] as const) {
  test(`独立构建 ${entry} 消费者，创建业务 schema 前已启用 jitless`, async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sck-zod-order-"));
    try {
      const main = join(tmp, "fixture.ts");
      await writeFile(main, `
        import { config, object, string } from ${JSON.stringify(entry)};
        const before = config().jitless === true;
        const parsed = object({ fixture: string() }).safeParse({ fixture: ${valid ? '"ok"' : '42'} }).success;
        console.log(JSON.stringify({ before, parsed }));
      `);
      const result = await build({
        configFile: false, logLevel: "silent", plugins: [browserZodJitless()],
        build: { write: false, minify: false, lib: { entry: main, formats: ["es"] } },
      });
      const compiled = Array.isArray(result) ? result[0] : result;
      if (!compiled || !("output" in compiled)) throw new Error("expected one in-memory fixture build");
      const chunk = compiled.output.find(output => output.type === "chunk" && output.isEntry);
      if (chunk?.type !== "chunk") throw new Error("fixture bundle has no entry");
      const executable = Bun.spawnSync(["node", "--input-type=module"], { stdin: Buffer.from(chunk.code), stdout: "pipe", stderr: "pipe" });
      expect(executable.exitCode, executable.stderr.toString()).toBe(0);
      expect(JSON.parse(executable.stdout.toString())).toEqual({ before: true, parsed: valid });
    } finally {
      await rm(tmp, { force: true, recursive: true });
    }
  }, 15_000);
}
