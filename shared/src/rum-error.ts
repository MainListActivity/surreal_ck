// 浏览器错误上报共享契约。隐私硬约束与 rum.ts 同级：
// 不设 cookie、不存 IP/UA 原文、不带用户/工作区标识、不做会话关联；
// 错误消息与 stack 在客户端脱敏后才允许上报（scrubErrorText），
// zod strict 保证多余字段在服务端被拒绝，CI 测试锁定字段全集。
import { z } from "zod";
import { RUM_LANGS, RUM_ROUTE_TEMPLATES } from "./rum-constants.js";

export { RUM_ERROR_PATH } from "./rum-constants.js";
export {
  RUM_ERROR_VERSION,
  RUM_ERROR_KINDS,
  scrubErrorText,
  scrubFrame,
  topFrame,
} from "./rum-error-core.js";
export type { RumErrorKind } from "./rum-error-core.js";
import { RUM_ERROR_VERSION, RUM_ERROR_KINDS } from "./rum-error-core.js";

export const rumErrorBeaconSchema = z
  .object({
    v: z.literal(RUM_ERROR_VERSION),
    k: z.enum(RUM_ERROR_KINDS),
    msg: z.string().min(1).max(300), // 已脱敏的规范化消息
    fr: z.string().max(200).optional(), // 顶部帧 文件名:行:列（不含查询串与凭证）
    p: z.enum(RUM_ROUTE_TEMPLATES), // 页面路径模板
    l: z.enum(RUM_LANGS),
    r: z.string().max(40).optional(), // release sha（best-effort，首事件可能缺失）
  })
  .strict();

export type RumErrorBeacon = z.infer<typeof rumErrorBeaconSchema>;

/** 隐私守卫：客户端上报允许出现的全部键——测试锁定，新增字段必须过评审。 */
export const RUM_ERROR_ALLOWED_PAYLOAD_KEYS = ["v", "k", "msg", "fr", "p", "l", "r"] as const;

