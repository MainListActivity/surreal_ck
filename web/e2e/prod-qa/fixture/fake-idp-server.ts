import { createServer, type Server } from "node:http";

// 假 IdP + 假应用 fixture：复刻登录链路结构（应用 /auth/login → 整页跳转 IdP 表单 →
// 提交 → /auth/callback → 应用首页）。凭证为固定 fixture 值，仅用于验证脚本逻辑。
export const FIXTURE_EMAIL = "qa@fixture.test";
export const FIXTURE_PASSWORD = "fixture-pass-123";

function page(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
}

export function startFixtureServer(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/auth/login") {
      res.writeHead(200, { "content-type": "text/html" });
      // 模拟 signinRedirect：JS 延迟跳转 IdP
      res.end(page(`<script>setTimeout(()=>{location.href="/idp/authorize"},200)</script><p>redirecting…</p>`));
      return;
    }
    if (url.pathname === "/idp/authorize") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        page(
          `<form method="post" action="/idp/login">
            <input type="email" name="email" autocomplete="username">
            <input type="password" name="password">
            <button type="submit">Sign in</button>
          </form>`,
        ),
      );
      return;
    }
    if (url.pathname === "/idp/login" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("email") === FIXTURE_EMAIL && params.get("password") === FIXTURE_PASSWORD) {
          res.writeHead(302, { location: "/auth/callback?code=fixture" });
          res.end();
        } else {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(
            page(
              `<form method="post" action="/idp/login">
                <p role="alert">Invalid credentials</p>
                <input type="email" name="email">
                <input type="password" name="password">
                <button type="submit">Sign in</button>
              </form>`,
            ),
          );
        }
      });
      return;
    }
    if (url.pathname === "/auth/callback") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(`<script>setTimeout(()=>{location.href="/"},150)</script><p>completing…</p>`));
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(`<div data-testid="app-shell">fixture workspace shell</div>`));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
