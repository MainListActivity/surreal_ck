import { parseArgs } from "node:util";
import { StringRecordId } from "surrealdb";
import { z } from "zod";
import { paddleHostedEnvironment } from "../../src/billing/paddle-api";
import { claimPaddlePurchase } from "../../src/billing/paddle-claim";
import { closeRootConnection, getRootDatabaseSession, initRootConnection } from "../../src/db/root-connection";

const targetSchema = z.object({
  customer: z.string().regex(/^ctm_[a-z0-9]+$/u),
  workspace: z.string().regex(/^workspace:.+$/u),
  "billing-account": z.string().regex(/^billing_account:.+$/u),
  actor: z.string().trim().min(1),
});
const inputSchema = z.union([
  targetSchema.extend({ subscription: z.string().regex(/^sub_[a-z0-9]+$/u), transaction: z.undefined() }),
  targetSchema.extend({ transaction: z.string().regex(/^txn_[a-z0-9]+$/u), subscription: z.undefined() }),
]);

try {
  const { values } = parseArgs({
    options: {
      subscription: { type: "string" },
      transaction: { type: "string" },
      customer: { type: "string" },
      workspace: { type: "string" },
      "billing-account": { type: "string" },
      actor: { type: "string" },
    },
  });
  const { data } = inputSchema.safeParse(values);
  const environment = paddleHostedEnvironment();
  if (!data) {
    console.error("请提供 --subscription 或 --transaction，以及 --customer、--workspace、--billing-account 与 --actor");
    process.exitCode = 1;
  } else if (!environment) {
    console.error("认领命令需要 Paddle 沙箱或已启用自动开通路径的正式环境");
    process.exitCode = 1;
  } else {
    await initRootConnection();
    const db = await getRootDatabaseSession("_system");
    const result = await claimPaddlePurchase(db, environment, {
      ...(data.subscription !== undefined ? { subscriptionId: data.subscription } : { transactionId: data.transaction }),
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
