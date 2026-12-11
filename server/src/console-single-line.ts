/**
 * 生产进程 console 单行化：Bun 对 object 参数做多行美化打印，
 * 每次 console.info(tag, fields) 在 journald 里膨胀成 6-8 行，
 * 是生产日志行数的主要放大器（与具体业务事件频率无关）。
 *
 * 只在生产入口 index.ts 安装；测试与 CLI 不经过该入口，
 * 各调用点的 console 参数契约（tag + fields 对象）不变，测试断言不受影响。
 *
 * 字段零丢失：对象 JSON 单行序列化，Error 保留 name/message/stack
 * （stack 换行转 ← 保持单行），循环引用与安全序列化失败都有兜底。
 */

const MAX_SERIALIZED_PART_LENGTH = 16_384;

function circularSafeReplacer(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return (_key, value) => {
    if (typeof value === "bigint") return `${value}n`;
    if (value instanceof Error) return serializeErrorFields(value);
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    return value;
  };
}

function serializeErrorFields(error: Error): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    name: error.name,
    message: error.message,
  };
  if (error.stack) fields.stack = error.stack.replaceAll("\n", " ← ");
  if (error.cause instanceof Error) fields.cause = serializeErrorFields(error.cause);
  return fields;
}

export function serializeConsolePart(part: unknown): string {
  if (typeof part === "string") return part;
  if (part === null) return "null";
  if (part === undefined) return "undefined";
  if (typeof part === "number" || typeof part === "boolean") return String(part);
  if (typeof part === "bigint") return `${part}n`;
  if (typeof part === "symbol" || typeof part === "function") return String(part);
  if (part instanceof Error) {
    // Error 直接作为参数时同样保留全部字段；序列化失败退化为 toString。
    try {
      return JSON.stringify(serializeErrorFields(part));
    } catch {
      return String(part);
    }
  }
  try {
    const json = JSON.stringify(part, circularSafeReplacer());
    return json ?? String(part);
  } catch {
    return String(part);
  }
}

function truncatePart(part: string): string {
  // 单行长度保险丝：异常巨型对象（例如误传整个响应体）不撑爆 journal，
  // 截断处标记保留长度信息，排障时能判断是被截断而非字段缺失。
  if (part.length <= MAX_SERIALIZED_PART_LENGTH) return part;
  return `${part.slice(0, MAX_SERIALIZED_PART_LENGTH)}…[truncated ${part.length - MAX_SERIALIZED_PART_LENGTH} chars]`;
}

type ConsoleMethod = (...args: unknown[]) => void;

/** 把任意 console 方法包装成单行适配器：参数逐个序列化后合并成一个字符串调用底层。 */
export function wrapConsoleMethod(original: ConsoleMethod): ConsoleMethod {
  return (...args: unknown[]) => {
    original(args.map((part) => truncatePart(serializeConsolePart(part))).join(" "));
  };
}

export function installSingleLineConsole(): void {
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  for (const method of methods) {
    console[method] = wrapConsoleMethod(console[method].bind(console));
  }
}
