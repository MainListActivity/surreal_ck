import { config } from "zod";

// 浏览器 CSP 不允许 eval。必须在任何共享 schema 模块创建对象前关闭 Zod 的 JIT fast path，
// 否则 Zod 会在 schema 初始化时用 Function("") 探测 eval 能力并产生 CSP 违规报告。
config({ jitless: true });
