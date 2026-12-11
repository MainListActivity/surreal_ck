import type { Queryable } from "../test-subjects/store";

/**
 * 续期单事务（dot 复核项）：认领 + 主体延期 + 名下全部 workspace 延期原子提交。
 * 任一步失败整体回滚（含认领本身）；事务内条件认领为空则 THROW 回滚。
 * 返回 "ok" 已提交 / "blocked" TTL 清理持栅栏被拒绝。
 */
export async function renewSubjectTransaction(
  db: Queryable,
  subject: string,
  next: Date,
  lease: Date,
): Promise<"ok" | "blocked"> {
  try {
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE test_subject SET purge_claimed_until = $lease
       WHERE subject = $subject AND (purge_claimed_until = NONE OR purge_claimed_until <= time::now());
       LET $claimed = (SELECT VALUE subject FROM test_subject WHERE subject = $subject AND purge_claimed_until = $lease);
       IF array::len($claimed) = 0 THEN THROW "renew_claim_blocked" END;
       UPDATE test_subject SET expires_at = $next WHERE subject = $subject;
       UPDATE workspace SET test_expires_at = $next
       WHERE owner_subject = $subject AND test_expires_at != NONE;
       COMMIT TRANSACTION;`,
      { subject, lease, next },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("renew_claim_blocked")) return "blocked";
    throw error;
  }
  // 提交成功后按精确租约值释放（租约已自然过期且清理另行认领时不会误清）；
  // 释放失败无害——租约 2 分钟自然过期。
  await db.query(
    `UPDATE test_subject SET purge_claimed_until = NONE
     WHERE subject = $subject AND purge_claimed_until = $lease;`,
    { subject, lease },
  ).catch(() => {});
  return "ok";
}
