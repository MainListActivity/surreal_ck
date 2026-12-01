import { MAX_CLAIM_ATTACHMENT_BYTES } from "@surreal-ck/shared/claims-portal";

/** 同一令牌失败计数窗口（15 分钟）。 */
export const FAIL_WINDOW_MS = 15 * 60 * 1000;

/** 窗口内失败次数达到该阈值后锁定。 */
export const FAIL_THRESHOLD = 5;

/** 超限后锁定时长（30 分钟）。 */
export const LOCK_MS = 30 * 60 * 1000;

/** 门户会话有效期（8 小时）。 */
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** 统一失败文案：不区分姓名 / 识别码哪一项错。 */
export const OPEN_FAILURE_MESSAGE = "姓名或识别码不正确";

export const SESSION_COOKIE_NAME = "claims_portal_sess";

export const ATTACHMENT_OFFICE_MIME_BY_EXTENSION = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv",
} as const;

export const ALLOWED_ATTACHMENT_MIME = [
  "application/pdf", "image/png", "image/jpeg", "image/jpg", "application/csv", "text/plain",
  ...Object.values(ATTACHMENT_OFFICE_MIME_BY_EXTENSION),
] as const;

/** 单附件大小上限：20MB。 */
export const MAX_ATTACHMENT_BYTES = MAX_CLAIM_ATTACHMENT_BYTES;

export const INTEREST_METHOD_SIMPLE = "simple" as const;
