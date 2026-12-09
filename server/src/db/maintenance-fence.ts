import { existsSync } from "node:fs";
import { SurrealQueryable, SurrealSession } from "surrealdb";
import { env } from "../env";

/**
 * 备份窗口维护写围栏（消除每晚备份全站停机的第一步）。
 *
 * 不变量：备份导出期间数据库不得有任何写入提交，否则逻辑导出是跨表/跨库撕裂的
 * 混合时点。围栏前的旧实现靠 systemctl 停掉 caddy/hono/owner 服务实现（全站 502/拒连
 * 约 2.5 分钟）。本模块把 hono 自己的写入在 SDK 层 fail-closed 拦下：围栏激活时
 * 所有写方法（create/insert/update/upsert/delete/relate/run/gql 与含写关键字的 query）
 * 以 MaintenanceFencedError 拒绝，读方法原样放行——hono 不停机、读 API 继续服务。
 *
 * 覆盖完整性：surrealdb.js 2.x 的 Surreal/SurrealSession 共享 SurrealQueryable 原型，
 * fork/newSession 派生会话同样继承，因此在原型上补丁即覆盖全部派生会话。
 * 激活源是 root 所有的标记文件（默认 /etc/surreal-ck/maintenance-fence.active），
 * 由备份窗口编排脚本创建/移除；文件缺失即不激活，零运维默认安全。
 */

export const MAINTENANCE_WRITE_FENCED_CODE = "maintenance-write-fenced";
export const MAINTENANCE_RETRY_AFTER_SEC = 120;

export class MaintenanceFencedError extends Error {
  readonly code = MAINTENANCE_WRITE_FENCED_CODE;
  constructor() {
    super("数据库备份维护窗口，写入暂被围栏，请稍后重试");
    this.name = "MaintenanceFencedError";
  }
}

/** 写关键字集合：出现在字符串字面量之外即按写处理（宁可误拦读，不可放过写）。 */
const WRITE_WORDS = new Set([
  "insert", "update", "delete", "create", "upsert", "relate", "merge",
  "define", "remove", "alter", "begin", "commit", "cancel", "rebuild",
]);

const WRITE_WORD_SCANNER = /[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * 保守判定 SQL 文本是否可能写入。剥离字符串字面量（单/双引号、反引号）与
 * `--`、`\/\* \*\/` 注释后扫描全部词元：任一写关键字或 `fn::` 出现即视为写。
 * 误拦的读在窗口内得到 503+Retry-After（fail-closed 方向），绝不误判写为读。
 */
export function sqlContainsWrite(sqlText: string): boolean {
  let out = "";
  let i = 0;
  while (i < sqlText.length) {
    const ch = sqlText[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < sqlText.length && sqlText[i] !== quote) {
        i += sqlText[i] === "\\" && quote !== "`" ? 2 : 1;
      }
      i += 1;
    } else if (ch === "-" && sqlText[i + 1] === "-") {
      const end = sqlText.indexOf("\n", i);
      i = end < 0 ? sqlText.length : end;
    } else if (ch === "/" && sqlText[i + 1] === "*") {
      const end = sqlText.indexOf("*/", i + 2);
      i = end < 0 ? sqlText.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  if (/fn::/u.test(out)) return true;
  for (const match of out.matchAll(WRITE_WORD_SCANNER)) {
    if (WRITE_WORDS.has(match[0].toLowerCase())) return true;
  }
  return false;
}

export type MaintenanceFenceProbe = {
  active(): boolean;
  /** 测试用：重置缓存强制下次重新 stat。 */
  reset(): void;
};

/** 标记文件探测：2 秒缓存，避免在请求热路径每次 stat。 */
export function createMaintenanceFenceProbe(
  filePath: string = env.SURREAL_MAINTENANCE_FENCE_FILE,
  ttlMs = 2_000,
  now: () => number = Date.now,
  exists: (path: string) => boolean = existsSync,
): MaintenanceFenceProbe {
  let cachedAt = -ttlMs;
  let cached = false;
  return {
    active() {
      const at = now();
      if (at - cachedAt >= ttlMs) {
        cachedAt = at;
        cached = exists(filePath);
      }
      return cached;
    },
    reset() {
      cachedAt = -ttlMs;
    },
  };
}

const defaultProbe = createMaintenanceFenceProbe();

/** 测试注入替换 probe；生产始终用默认文件 probe。 */
let activeProbe: MaintenanceFenceProbe = defaultProbe;

export function setMaintenanceFenceProbeForTests(probe: MaintenanceFenceProbe | null): void {
  activeProbe = probe ?? defaultProbe;
}

export function maintenanceActive(): boolean {
  return activeProbe.active();
}

function fenced(): never {
  throw new MaintenanceFencedError();
}

const WRITE_METHODS = ["create", "insert", "update", "upsert", "delete", "relate", "run", "gql"] as const;
const SESSION_WRITE_METHODS = ["transaction", "beginTransaction"] as const;

type AnyFn = (...args: never[]) => unknown;

let installed = false;

/**
 * 在 SDK 原型上安装写围栏（幂等）。补丁方法在围栏未激活时完全透传——
 * 全部既有集成测试在无标记文件环境下即验证透传路径无行为差异。
 */
export function installSurrealWriteFence(): void {
  if (installed) return;
  installed = true;

  const proto = SurrealQueryable.prototype as unknown as Record<string, AnyFn>;
  for (const name of WRITE_METHODS) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    proto[name] = function (this: unknown, ...args: never[]) {
      if (maintenanceActive()) fenced();
      return original.apply(this, args);
    } as AnyFn;
  }

  const originalQuery = proto.query;
  proto.query = function (this: unknown, ...args: never[]) {
    if (maintenanceActive()) {
      const first = args[0] as unknown;
      // 无法静态判定为非字符串（BoundQuery/QueryLike 数组）时 fail-closed。
      if (typeof first !== "string" || sqlContainsWrite(first)) fenced();
    }
    return originalQuery.apply(this, args);
  } as AnyFn;

  const sessionProto = SurrealSession.prototype as unknown as Record<string, AnyFn>;
  for (const name of SESSION_WRITE_METHODS) {
    const original = sessionProto[name];
    if (typeof original !== "function") continue;
    sessionProto[name] = function (this: unknown, ...args: never[]) {
      if (maintenanceActive()) fenced();
      return original.apply(this, args);
    } as AnyFn;
  }
}
