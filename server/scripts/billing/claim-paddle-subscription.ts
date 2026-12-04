import { parseArgs } from "node:util";
import { StringRecordId } from "surrealdb";
import { z } from "zod";
import { claimPaddleSandboxSubscription } from "../../src/billing/paddle-claim";
import { closeRootConnection, getRootDatabaseSession, initRootConnection } from "../../src/db/root-connection";
import { env } from "../../src/env";

const inputSchema = z.object({
  subscription: z.string().regex(/^sub_[a-z0-9]+$/u),
  customer: z.string().regex(/^ctm_[a-z0-9]+$/u),
  workspace: z.string().regex(/^workspace:.+$/u),
  "billing-account": z.string().regex(/^billing_account:.+$/u),
  actor: z.string().trim().min(1),
});

try {
  const { values } = parseArgs({
    options: {
      subscription: { type: "string" },
      customer: { type: "string" },
      workspace: { type: "string" },
      "billing-account": { type: "string" },
      actor: { type: "string" },
    },
  });
  const { data } = inputSchema.safeParse(values);
  if (!data) {
    console.error("请提供 --subscription、--customer、--workspace、--billing-account 与 --actor");
    process.exitCode = 1;
  } else if (env.PADDLE_ENVIRONMENT !== "sandbox") {
    console.error("认领命令需要 Paddle 沙箱环境");
    process.exitCode = 1;
  } else {
    await initRootConnection();
    const db = await getRootDatabaseSession("_system");
    const result = await claimPaddleSandboxSubscription(db, {
      subscriptionId: data.subscription,
      customerId: data.customer,
      workspace: new StringRecordId(data.workspace),
      billingAccount: new StringRecordId(data["billing-account"]),
      actorSubject: data.actor,
    });
    console.info(`[paddle-claim] ${result}`);
    if (result !== "claimed") process.exitCode = 1;
  }
} catch {
  console.error("[paddle-claim] 认领失败");
  process.exitCode = 1;
} finally {
  await closeRootConnection();
}
