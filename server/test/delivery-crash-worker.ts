// 集成测试用：在独立进程里领取执行租约、写入一个进度检查点、再次领取后被 SIGKILL，模拟交付执行中途进程被杀。
import { Surreal } from "surrealdb";
import { DeliveryOrderStore } from "../src/delivery/order-store";

const { CRASH_DB_URL, CRASH_DB_USER, CRASH_DB_PASS, CRASH_NAMESPACE, CRASH_ORDER, CRASH_STAGE, CRASH_LEASE_MS } = process.env;
const db = new Surreal();
await db.connect(CRASH_DB_URL!, { authentication: { username: CRASH_DB_USER!, password: CRASH_DB_PASS! } });
await db.use({ namespace: CRASH_NAMESPACE!, database: "_system" });
const store = new DeliveryOrderStore("sandbox", async () => db, Number(CRASH_LEASE_MS));
const lease = await store.claim(false, CRASH_ORDER);
if (lease?.stage !== CRASH_STAGE) process.exit(2);
const state = await store.checkpoint(CRASH_ORDER!, lease.leaseId, {
  kind: "progress", resources: [{ kind: "server", id: `${CRASH_STAGE}-1` }],
});
if (state !== CRASH_STAGE) process.exit(3);
const again = await store.claim(false, CRASH_ORDER);
if (!again) process.exit(4);
process.stdout.write(`${JSON.stringify(again)}\n`);
process.kill(process.pid, "SIGKILL");
