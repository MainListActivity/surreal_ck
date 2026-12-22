import type { NativeQuotaErrorEnvelope, NativeQuotaViolation } from "./error-contracts";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordOfUnknown(value: unknown): Record<string, unknown> | null {
  if (!isObject(value)) return null;
  const constructor = value.constructor;
  if (typeof constructor === "function") {
    // Match the existing record decoder (including dictionary objects without a constructor).
    const prototype: unknown = constructor.prototype;
    if (!isObject(prototype) || !Object.hasOwn(prototype, "isPrototypeOf")) return null;
  }
  const result: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (key === "__proto__" || !Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    if (typeof key !== "string") return null;
    result[key] = value[key];
  }
  return result;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function integer(value: unknown): value is number | bigint {
  return typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value));
}

function unsigned(value: unknown): value is number | bigint {
  return integer(value) && value >= 0;
}

export function readNativeQuotaErrorEnvelope(value: unknown): NativeQuotaErrorEnvelope | null {
  if (!isObject(value)) return null;
  const { code, retryable, details } = value;
  if (!nonempty(code) || typeof retryable !== "boolean") return null;
  const record = recordOfUnknown(details);
  return record && { code, retryable, details: record };
}

export function readNativeQuotaViolation(value: unknown): NativeQuotaViolation | null {
  if (!isObject(value)) return null;
  const { resource, table, rule_ids, limit, current, delta, projected, over_by } = value;
  if ((resource !== "table" && resource !== "field" && resource !== "record") || !nonempty(table)
    || !Array.isArray(rule_ids) || !unsigned(limit) || !unsigned(current) || !integer(delta)
    || !unsigned(projected) || !unsigned(over_by)) return null;
  const rules: string[] = [];
  for (let index = 0; index < rule_ids.length; index++) {
    const id: unknown = rule_ids[index];
    if (!nonempty(id)) return null;
    rules.push(id);
  }
  return { resource, table, rule_ids: rules, limit, current, delta, projected, over_by };
}
