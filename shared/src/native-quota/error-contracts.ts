// Keep the browser's synchronous error classifier independent of admin schemas.
import * as z from "zod/mini";

const IntSchema = z.union([z.int(), z.bigint()]);
const UIntSchema = z.union([z.int().check(z.nonnegative()), z.bigint().check(z.nonnegative())]);
const NativeQuotaResourceSchema = z.enum(["table", "field", "record"]);

export const NativeQuotaViolationSchema = z.object({
  resource: NativeQuotaResourceSchema,
  table: z.string().check(z.minLength(1)),
  rule_ids: z.array(z.string().check(z.minLength(1))),
  limit: UIntSchema,
  current: UIntSchema,
  delta: IntSchema,
  projected: UIntSchema,
  over_by: UIntSchema,
});
export type NativeQuotaViolation = z.infer<typeof NativeQuotaViolationSchema>;

export const NativeQuotaErrorEnvelopeSchema = z.object({
  code: z.string().check(z.minLength(1)),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()),
});
export type NativeQuotaErrorEnvelope = z.infer<typeof NativeQuotaErrorEnvelopeSchema>;
