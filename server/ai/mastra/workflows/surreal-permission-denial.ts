import { NotAllowedError } from "surrealdb";

export class RouterToolPermissionDenied extends Error {
  constructor() { super("Router tool permission denied"); }
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
const legacyDenial = /^IAM error: Not enough permissions(?: to perform this action)?[.!]?$/i;

function deniedAuth(details: unknown): boolean {
  const auth = fields(details);
  return auth?.kind === "Auth" && fields(auth.details)?.kind === "NotAllowed";
}

export function isSurrealPermissionDenied(error: unknown): boolean {
  if (error instanceof RouterToolPermissionDenied) return true;
  if (error instanceof NotAllowedError) return deniedAuth(error.details);
  return error instanceof Error && legacyDenial.test(error.message);
}

// 实测 Mastra 1.36 的 tool-error：SDK 原错被序列化到 TOOL_EXECUTION_FAILED.cause。
// 不匹配一般模型错误、身份过期或工具输出正文；不转发 cause、args 或资源标识。
export function isDeniedMastraToolError(error: unknown): boolean {
  if (isSurrealPermissionDenied(error)) return true;
  const wrap = fields(error);
  if (wrap?.domain !== "TOOL" || (wrap.id ?? wrap.code) !== "TOOL_EXECUTION_FAILED") return false;
  const cause = fields(wrap.cause);
  if (cause?.name === "NotAllowedError" && cause.kind === "NotAllowed") return deniedAuth(cause.details);
  return cause?.name === "Error" && typeof cause.message === "string" && legacyDenial.test(cause.message);
}
