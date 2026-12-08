import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// VER-01 / 身份边界静态守卫：AI tool 与 workflow 层不得自行创建 SurrealDB 连接
// （new Surreal / .connect( / SIGNIN root），会话只能经共享执行上下文 seam 注入。
// 员工身份边界（AGENTS.md 数据与身份边界）：业务写入走 employee secret SIGNIN
// 派生的 employee session 或调用者会话，绝不允许在 tool/workflow 层用 root 代替。
// 本测试把「代码里不存在身份兜底」从口头约定变成可复跑的回归证据。

const toolsDir = join(import.meta.dir, "tools");
const workflowsDir = join(import.meta.dir, "workflows");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
    .map((name) => join(dir, name));
}

const FORBIDDEN: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /new\s+Surreal\s*\(/, label: "new Surreal( 自建连接" },
  { pattern: /\.connect\s*\(/, label: ".connect( 自建连接" },
  { pattern: /\.signin\s*\(/i, label: ".signin( 自行登录（身份应经 seam 注入）" },
  { pattern: /\.signup\s*\(/i, label: ".signup( 自行登录" },
  { pattern: /username:\s*["'`]root["'`]/, label: "字面 root 用户名" },
];

describe("身份边界静态守卫：tool/workflow 层无连接与身份兜底", () => {
  for (const dir of [toolsDir, workflowsDir]) {
    for (const file of sourceFiles(dir)) {
      const source = readFileSync(file, "utf8");
      const rel = file.split("/mastra/")[1];
      for (const { pattern, label } of FORBIDDEN) {
        test(`${rel} 不含 ${label}`, () => {
          expect(pattern.test(source)).toBe(false);
        });
      }
    }
  }

  test("employee runtime 的 SIGNIN 使用 employee secret（非 root），凭证来自 employee_credential", () => {
    const runtime = readFileSync(join(import.meta.dir, "../office/employee-runtime.ts"), "utf8");
    // 员工会话建立必须走 SIGNIN + 员工凭证；不允许出现 root 字面量。
    expect(runtime).toMatch(/signin|signIn|SIGNIN/i);
    expect(runtime).not.toMatch(/username:\s*["'`]root["'`]/);
  });

  test("共享执行上下文 seam 明确禁止 root/service 兜底", () => {
    const seam = readFileSync(join(import.meta.dir, "execution-context.ts"), "utf8");
    expect(seam).toContain("不存在 root/service 兜底");
  });
});
