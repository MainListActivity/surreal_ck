import type { Queryable } from "../test-subjects/store";

/**
 * 续期单事务（老板终裁 2026-12-11）：主体延期 + 名下全部 workspace 延期原子提交。
 * 手动 purge 会先打持久 purge_in_progress 标记（不自动过期、失败保留可重试）——
 * 续期在事务内以条件 UPDATE 排除该标记，见到即拒（"blocked"）；任一步失败整体回滚。
 *
 * 判定依据（dot 复核 2026-12-11）：是否拿到续期只看本次条件 UPDATE 自己返回的行——
 * UPDATE 的 WHERE 不满足时返回空数组，此时 THROW 回滚。不再做事后 SELECT 重读：
 * 重读到的状态无法证明是本事务所写，在并发语义下不是有效判定。
 */
export async function renewSubjectTransaction(
  db: Queryable,
  subject: string,
  next: Date,
): Promise<"ok" | "blocked"> {
  try {
    await db.query(
      `BEGIN TRANSACTION;
       LET $updated = (UPDATE test_subject SET expires_at = IF expires_at > $next THEN expires_at ELSE $next END
         WHERE subject = $subject AND purge_in_progress != true);
       IF array::len($updated) = 0 THEN THROW "renew_claim_blocked" END;
       UPDATE workspace SET test_expires_at = IF test_expires_at > $next THEN test_expires_at ELSE $next END
         WHERE owner_subject = $subject AND test_expires_at != NONE;
       COMMIT TRANSACTION;`,
      { subject, next },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("renew_claim_blocked")) return "blocked";
    throw error;
  }
  return "ok";
}
