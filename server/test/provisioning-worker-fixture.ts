/** 仅供联测：以独立进程运行开通任务 worker，由测试强制结束，模拟后端在开通中途退出。 */
import { Surreal } from "surrealdb";
import { createWorkspaceCreator } from "../src/workspaces/create-workspace";
import { SurrealTrialJobStore } from "../src/workspaces/pro-trial-job-store";
import { ProTrialJobs } from "../src/workspaces/pro-trial-jobs";
import { SurrealTrialStore } from "../src/workspaces/pro-trial-store";
import type { TrialOffer } from "../src/workspaces/pro-trial";

const { url, name, offer } = JSON.parse(process.argv[2]!) as { url: string; name: string; offer: TrialOffer };
const connect = async (database: string) => {
  const db = new Surreal();
  await db.connect(url, { authentication: { username: "root", password: "local-test" }, namespace: "main", database });
  return db;
};
const system = await connect("_system");
const store = new class extends SurrealTrialStore {
  override async offer() { return offer; }
}(async () => system);
new ProTrialJobs(new SurrealTrialJobStore(async () => system), store, createWorkspaceCreator({
  namespace: "main", generateId: () => name, getDbSession: connect, loadTemplatePackScripts: async () => [],
  loadTemplateScripts: async () => [
    { version: 1, name: "first", sql: "DEFINE TABLE interrupted_first SCHEMALESS; CREATE interrupted_first:once;" },
    { version: 2, name: "second", sql: "DEFINE TABLE interrupted_second SCHEMALESS; SLEEP 5m;" },
  ],
})).startWorker();
