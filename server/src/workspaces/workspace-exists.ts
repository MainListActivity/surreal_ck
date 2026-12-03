import { getRootDatabaseSession } from "../db/root-connection";

/**
 * 工作区索引（_system.workspace）里是否还有这个库。只用于平台维护判定（如放弃已删除工作区的后台任务）。
 * 查询失败直接抛出，由调用方按临时失败处理，不能把“查不到”和“查失败”混为一谈。
 */
export async function workspaceDatabaseExists(database: string): Promise<boolean> {
  const system = await getRootDatabaseSession("_system");
  const [rows] = await system.query<[string[]]>(
    "SELECT VALUE db_name FROM workspace WHERE db_name = $db LIMIT 1;",
    { db: database },
  ).collect();
  return Array.isArray(rows) && rows.length > 0;
}
