import { parseArgs } from "node:util";
import { backfillUnboundPaddleProduct, inventoryUnboundPaddleProducts } from "../../src/billing/paddle-product-backfill";
import { closeRootConnection, getRootDatabaseSession, initRootConnection } from "../../src/db/root-connection";

try {
  const { values } = parseArgs({ options: {
    workspace: { type: "string" },
    apply: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
  } });
  if ((values.workspace && values.all) || (values.apply && !values.workspace && !values.all)) {
    throw new Error("写入需明确选择 --workspace <slug> 或 --all；两者不能同时使用");
  }
  await initRootConnection();
  const db = await getRootDatabaseSession("_system");
  const candidates = await inventoryUnboundPaddleProducts(db, values.workspace);
  for (const item of candidates) {
    const state = !item.revision ? "review_required"
      : !values.apply ? "ready"
      : await backfillUnboundPaddleProduct(db, item.id) ? "bound" : "skipped";
    console.info(JSON.stringify({ workspace: item.slug, item: String(item.id), revision: item.revision?.toString() ?? null, state }));
    if (values.apply && state === "review_required") process.exitCode = 1;
  }
  console.info(`[paddle-hosted-products] ${values.apply ? "回填" : "只读盘点"}：${candidates.length} 项`);
} catch (error) {
  console.error(error instanceof Error && error.message.startsWith("写入需明确") ? error.message : "[paddle-hosted-products] 操作失败");
  process.exitCode = 1;
} finally {
  await closeRootConnection();
}
