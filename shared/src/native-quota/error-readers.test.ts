import { expect, test } from "bun:test";
import { NativeQuotaErrorEnvelopeSchema, NativeQuotaViolationSchema } from "./error-contracts";
import { readNativeQuotaErrorEnvelope, readNativeQuotaViolation } from "./error-readers";

const envelope = { code: "quota_exceeded", retryable: false, details: { usage: 0, extra: ["fixture"] } };
const violation = {
  resource: "record", table: "fixture", rule_ids: ["limited"], limit: 10, current: 10,
  delta: -1, projected: 10, over_by: 0,
};
const long = "x".repeat(8_192);

test("手写额度错误消息与既有 schema 的通过条件和输出一致", () => {
  class FixtureDetails { readonly value = true; }
  const posted = { code: "ok", retryable: true, details: Object.assign(Object.create(null) as object, { a: 1 }) };
  const samples: unknown[] = [
    envelope, posted, null, [], undefined, "quota_exceeded", 1,
    { retryable: false, details: {} }, { ...envelope, code: 7 }, { ...envelope, retryable: "false" },
    { ...envelope, details: undefined }, { ...envelope, details: null }, { ...envelope, details: [] },
    { ...envelope, details: new FixtureDetails() }, { ...envelope, details: new Date(0) },
    { ...envelope, details: { absent: undefined, count: 0, label: long } },
    { ...envelope, unknown: "stripped" }, { ...envelope, code: "" }, { ...envelope, code: " " }, { ...envelope, code: long },
    { ...envelope, details: { [Symbol("non-string")]: true } },
    { ...envelope, details: Object.defineProperty({ a: 1 }, "hidden", { value: 2 }) },
    { ...envelope, details: { constructor: "sent as data", dynamic: true } },
  ];
  for (const sample of samples) {
    const control = NativeQuotaErrorEnvelopeSchema.safeParse(sample);
    expect(readNativeQuotaErrorEnvelope(sample)).toEqual(control.success ? control.data : null);
  }
});

test("手写额度明细保留原 strip、整数/BigInt 及超长非空字符串语义", () => {
  const sparse: unknown[] = [];
  sparse.length = 1;
  const samples: unknown[] = [
    violation, null, [], undefined, "record", { resource: "record" },
    { ...violation, resource: "field", extra: true }, { ...violation, resource: "table" }, { ...violation, resource: "seat" },
    { ...violation, table: "" }, { ...violation, table: long },
    { ...violation, rule_ids: [long] }, { ...violation, rule_ids: [""] }, { ...violation, rule_ids: [] },
    { ...violation, rule_ids: 1 }, { ...violation, rule_ids: [1] },
    { ...violation, rule_ids: sparse }, { ...violation, rule_ids: undefined },
    { ...violation, limit: -1 }, { ...violation, limit: -1n }, { ...violation, limit: -0 },
    { ...violation, limit: Number.MAX_SAFE_INTEGER }, { ...violation, limit: Number.MAX_SAFE_INTEGER + 1 },
    { ...violation, limit: 100_000_000_000_000_000n }, { ...violation, limit: 10n },
    { ...violation, limit: NaN }, { ...violation, limit: Infinity }, { ...violation, limit: "10" },
    { ...violation, current: 1.5 }, { ...violation, projected: -1 }, { ...violation, over_by: -1 },
    { ...violation, delta: -1n }, { ...violation, delta: -1.5 }, { ...violation, delta: -Infinity },
  ];
  for (const sample of samples) {
    const control = NativeQuotaViolationSchema.safeParse(sample);
    expect(readNativeQuotaViolation(sample)).toEqual(control.success ? control.data : null);
  }
});
