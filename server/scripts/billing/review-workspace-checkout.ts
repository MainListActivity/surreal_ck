import { parseArgs } from "node:util";
import { RecordId } from "surrealdb";
import { z } from "zod";
import { paddleHostedEnvironment } from "../../src/billing/paddle-api";
import { paddleCheckoutProvider } from "../../src/billing/paddle-checkout-provider";
import { releaseCheckoutAfterProviderAttestation, reviewLegacyCheckout } from "../../src/billing/paddle-checkout-recovery";
import { closeRootConnection, getRootDatabaseSession } from "../../src/db/root-connection";
import { env } from "../../src/env";

const args = z.object({
  attempt: z.uuid().optional(),
  "legacy-claim": z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  environment: z.enum(["sandbox", "production"]),
  "paddle-confirmed-no-chargeable-order": z.string().regex(/^[A-Za-z0-9_-]{6,100}$/u),
  operator: z.string().min(1).max(160),
  reviewer: z.string().min(1).max(160),
  apply: z.literal(true),
}).refine(input => Boolean(input.attempt) !== Boolean(input["legacy-claim"]));

async function main() {
  const { values } = parseArgs({ options: {
    attempt: { type: "string" },
    "legacy-claim": { type: "string" },
    environment: { type: "string" },
    "paddle-confirmed-no-chargeable-order": { type: "string" },
    operator: { type: "string" },
    reviewer: { type: "string" },
    apply: { type: "boolean" },
  } });
  const parsed = args.safeParse(values);
  if (!parsed.success) throw new Error("必须按运行手册提供准确环境、意图编号、Paddle 未创建的正式工单、两名批准人及 --apply。");
  const input = parsed.data;
  if (input.environment !== paddleHostedEnvironment() || !env.PADDLE_API_KEY) throw new Error("与当前授权计费环境不符。");

  const db = await getRootDatabaseSession("_system");
  const provider = paddleCheckoutProvider({ environment: input.environment, apiKey: env.PADDLE_API_KEY });
  const evidence = { environment: input.environment, supportCase: input["paddle-confirmed-no-chargeable-order"],
    requestedBy: input.operator, reviewedBy: input.reviewer };
  const state = input.attempt
    ? await releaseCheckoutAfterProviderAttestation(db, provider, { ...evidence, attemptId: new RecordId("paddle_checkout_attempt", input.attempt) })
    : await reviewLegacyCheckout(db, provider, { ...evidence, claimId: new RecordId("paddle_checkout_claim", input["legacy-claim"]!) });
  console.info(JSON.stringify({ state }));
  if (state !== "released") process.exitCode = 1;
}

if (import.meta.main) {
  await main().catch((error) => {
    // Keep expected option errors explicit, without dumping provider bodies, tokens, or SQL parameters.
    console.error(error instanceof Error && error.message.startsWith("必须按运行手册")
      ? error.message : "工作区结账未释放；复核环境、工单或留待人工处理。");
    process.exitCode = 1;
  }).finally(() => closeRootConnection());
}
