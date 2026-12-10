import { z } from "zod";

/**
 * G2 运营代办开通（POST /api/ops/invitations）请求体。
 * 组合动作：IdP 建用户（幂等复用）→ 以其为 owner 建 workspace → 绑定产品
 * 权益（内容访问）→ 授予 AI 额度桶。链路为异步契约：POST 在同步窗口内
 * 完成则直接返回结果，超时返回 processing 供轮询 GET；激活链接经
 * collect-delivery 一次性收取。activation_url 属一次性凭证，不写审计、不入证据。
 * 断链/24h 过期补救走 POST /api/ops/invitations/:idempotencyKey/resend
 * （subscription.manage）：向 IdP 重铸链接并暂存回行，仍经 collect-delivery
 * 收取；未收取或上次重签发仍在 token 有效期内的重放不重复铸链。
 */
export const createOpsInvitationSchema = z.object({
  email: z.string().trim().email().max(200),
  displayName: z.string().trim().min(1).max(80),
  workspaceSlug: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u)
    .max(40),
  /** 试用就绪模式：只建 IdP 用户与激活链接，不建工作区/权益/额度——用户激活后处于
   *  「有资格、零工作区」状态，可走真实 CreateWorkspaceDialog 流程（前端开通进度实测用）。
   *  试用资格授予由调用方在完成后补充（test-kit 负责计费账户与 eligibility）。 */
  trialReady: z.boolean().optional(),
  workspaceName: z.string().trim().min(1).max(80).optional(),
  /** 既有商业套餐键（manual 分配，不产生付费事实）；默认 pro。pro（2/6/4）装不下
   *  bankruptcy-claims 模板；需要试用模板容量时显式传 planKey="trial" 并配
   *  quotaPlanRevisionId 指定修订（如 quota_plan_revision:trial_v2）。不存在的
   *  套餐或修订会显式拒绝，绝不静默回退到 pro。 */
  planKey: z.string().trim().regex(/^[a-z][a-z0-9_]{1,63}$/u).default("pro"),
  /** 缺省时回退 pro_trial_configuration:current 批准的产品版本。 */
  productPlanRevisionId: z
    .string()
    .startsWith("product_plan_revision:")
    .optional(),
  /** 显式指定容量修订（quota_plan_revision 记录），须属于 planKey 对应套餐；
   *  缺省用该套餐 active_revision。manual 分配 trial 模板修订必须显式指定。 */
  quotaPlanRevisionId: z
    .string()
    .startsWith("quota_plan_revision:")
    .optional(),
  aiAllowance: z.object({
    amount: z.number().int().positive(),
    expiresAt: z.string().datetime(),
    label: z.string().trim().min(1).max(80).default("邀请试点 AI 额度"),
  }).strict(),
  reason: z.string().trim().min(1).max(500),
  idempotencyKey: z.string().min(8).max(200),
}).strict();

export type CreateOpsInvitation = z.infer<typeof createOpsInvitationSchema>;
