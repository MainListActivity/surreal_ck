import type { Queryable } from "../test-subjects/store";

/**
 * 续期单事务（老板终裁 2026-12-11）：主体延期 + 名下全部 workspace 延期原子提交。
 * 手动 purge 会先打持久 purge_in_progress 标记（不自动过期、失败保留可重试）——
 * 续期在事务内以条件 UPDATE 排除该标记，见到即拒（"blocked"）；任一步失败整体回滚。
 * 无租约、无代际、无释放——标记本身即全部互斥语义。
 */
export async function renewSubjectTransaction(
  db: Queryable,
  subject: string,
  next: Date,
): Promise<"ok" | "blocked"> {
  try {
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE test_subject SET expires_at = $next
       WHERE subject = $subject AND purge_in_progress != true;
       LET $claimed = (SELECT VALUE subject FROM test_subject WHERE subject = $subject AND expires_at = $next);
       IF array::len($claimed) = 0 THEN THROW "renew_claim_blocked" END;
       UPDATE workspace SET test_expires_at = $next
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
