// 浏览器错误上报共享契约。隐私硬约束与 rum.ts 同级：
// 不设 cookie、不存 IP/UA 原文、不带用户/工作区标识、不做会话关联；
// 错误消息与 stack 在客户端脱敏后才允许上报（scrubErrorText），
// zod strict 保证多余字段在服务端被拒绝，CI 测试锁定字段全集。
import { z } from "zod";

export { RUM_ERROR_PATH } from "./rum-constants.js";
export const RUM_ERROR_VERSION = 1 as const;

export const RUM_ERROR_KINDS = ["error", "unhandledrejection", "resource", "chunkload"] as const;
export type RumErrorKind = (typeof RUM_ERROR_KINDS)[number];

export const rumErrorBeaconSchema = z
  .object({
    v: z.literal(RUM_ERROR_VERSION),
    k: z.enum(RUM_ERROR_KINDS),
    msg: z.string().min(1).max(300), // 已脱敏的规范化消息
    fr: z.string().max(200).optional(), // 顶部帧 文件名:行:列（不含查询串与凭证）
    p: z.string().min(1).max(120), // 页面路径模板
    l: z.string().min(2).max(8),
    r: z.string().max(40).optional(), // release sha（best-effort，首事件可能缺失）
  })
  .strict();

export type RumErrorBeacon = z.infer<typeof rumErrorBeaconSchema>;

/** 隐私守卫：客户端上报允许出现的全部键——测试锁定，新增字段必须过评审。 */
export const RUM_ERROR_ALLOWED_PAYLOAD_KEYS = ["v", "k", "msg", "fr", "p", "l", "r"] as const;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// JWT：三段 base64url（头部以 eyJ 开头为典型特征，放宽到任意三段长 token）
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const HEX_RE = /\b[0-9a-fA-F]{16,}\b/g;
const LONGNUM_RE = /\b\d{6,}\b/g;
const QUERY_RE = /(\?[A-Za-z0-9_&=.%+-]*)|(\?[^\s"')]*)/g;
const WS_RE = /\s+/g;

/**
 * 客户端脱敏：去掉 URL 查询串、邮箱、JWT、长十六进制/UUID、长数字 ID。
 * 输出只做聚合统计，绝不还原——脱敏是单向的。
 */
export function scrubErrorText(input: string, maxLen = 300): string {
  let out = input.slice(0, 2000);
  out = out.replace(JWT_RE, "[token]");
  out = out.replace(EMAIL_RE, "[email]");
  out = out.replace(UUID_RE, "[id]");
  out = out.replace(HEX_RE, "[hex]");
  out = out.replace(QUERY_RE, "?");
  out = out.replace(LONGNUM_RE, "[n]");
  out = out.replace(WS_RE, " ").trim();
  return out.slice(0, maxLen);
}

/** 顶部帧规范化：只保留 文件名:行:列，丢弃 origin、查询串与括注。 */
export function scrubFrame(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  if (/^(?:chrome|moz|safari)-extension:/.test(raw.trim()) || raw.includes("-extension://")) return undefined;
  const match = raw.match(/([A-Za-z0-9_./-]+\.(?:js|mjs|ts|svelte))(?:\?[^\s:)]*)?:(\d+):(\d+)/);
  if (!match) return undefined;
  // 只保留路径末两段，避免泄露目录结构细节之外的噪声（且规范化利于聚合）
  const file = match[1].split("/").slice(-2).join("/");
  return `${file}:${match[2]}:${match[3]}`.slice(0, 200);
}

/** 从 raw stack 提取首个应用帧（跳过浏览器内置帧）。 */
export function topFrame(stack: string | undefined | null): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split("\n").slice(0, 8)) {
    const frame = scrubFrame(line);
    if (frame) return frame;
  }
  return undefined;
}
