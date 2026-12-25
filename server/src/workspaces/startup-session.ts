import { scopeDatabaseRole, viewerPolicyEnabled } from "./workspace-ticket-role";
import type { SessionUser } from "@surreal-ck/shared";
import type { WorkspaceListItem, WorkspaceStartupResponse } from "@surreal-ck/shared/dto";
import { env } from "../env";
import { HttpError } from "../http-error";
import { OidcUpstreamError } from "../oidc/upstream-fetch";
import type { IdpTokenScopeAdapter } from "./idp-scope-adapter";
import type { createMemberRecheckReader } from "./member-recheck";
import type { SurrealTokenScope, WorkspaceScopeModule } from "./workspace-scope";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";

/** 没传 slug 才可选默认库。空/非法 slug 不能意外降为默认。
 * 未知字段一律忽略（新旧页面前后兼容），只读取 workspaceSlug/listOnly/recheckSlug 三个白名单字段，
 * 这三个字段的类型与格式校验不变；权限、身份和工作区授权始终只来自服务端验签会话，不读取任何客户端附带字段。 */
export function readStartupTarget(body: unknown): { workspaceSlug?: string; listOnly?: true; recheckSlug?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "workspace-startup-target-invalid", "Invalid workspace startup selection");
  }
  const input = body as Record<string, unknown>;
  if (Object.hasOwn(input, "recheckSlug")) {
    const recheckSlug = input.recheckSlug;
    if (Object.hasOwn(input, "workspaceSlug") || Object.hasOwn(input, "listOnly")
      || typeof recheckSlug !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(recheckSlug)) {
      throw new HttpError(400, "workspace-startup-target-invalid", "Invalid single-row recheck");
    }
    return { recheckSlug };
  }
  if (Object.hasOwn(input, "listOnly")) {
    if (input.listOnly === true && !Object.hasOwn(input, "workspaceSlug")) return { listOnly: true };
    throw new HttpError(400, "workspace-startup-target-invalid", "Cannot supply a target for a list-only request");
  }
  if (!Object.hasOwn(input, "workspaceSlug")) return {};
  const workspaceSlug = input.workspaceSlug;
  if (typeof workspaceSlug !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(workspaceSlug)) {
    throw new HttpError(400, "workspace-startup-target-invalid", "Invalid workspaceSlug");
  }
  return { workspaceSlug };
}

function hasScope(raw: Record<string, unknown>, scope: SurrealTokenScope): boolean {
  return raw.ns === env.SURREAL_NS && raw.db === scope.db && raw.ac === scope.ac
    && Array.isArray(raw.RL) && raw.RL.length === 1 && raw.RL[0] === scopeDatabaseRole(scope);
}

const forbidden = () => new HttpError(403, "workspace-forbidden", "Workspace is not accessible");
const inactive = () => new HttpError(403, "workspace-membership-inactive", "你已不是该工作区成员，请联系管理员");
const unreadable = () => new HttpError(503, "workspace-startup-membership-unavailable", "Current workspace membership could not be verified");
const drift = () => new HttpError(409, "workspace-user-drift", "Workspace user drift detected");
const invalidTicket = () => new HttpError(502, "workspace-startup-token-invalid", "Invalid workspace scope token");

/** 从经过 OIDC 验签的会话开始，和老流程使用同样的权威列表、切库授权、IdP 签发。 */
export async function startWorkspaceSession({ user, workspaceSlug, listOnly, recheckSlug }: {
  user: SessionUser; workspaceSlug?: string; listOnly?: true; recheckSlug?: string;
}, deps: {
  workspaceScope: WorkspaceScopeModule;
  idp: IdpTokenScopeAdapter;
  verifyIssued: (token: string) => Promise<Record<string, unknown>>;
  readMember: ReturnType<typeof createMemberRecheckReader>;
  now?: () => number;
}): Promise<WorkspaceStartupResponse> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const exp = user.raw.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= now()) {
    throw new HttpError(401, "oidc-claim-invalid", "Bearer token claims are invalid");
  }
  const assertUnexpired = () => {
    if (exp <= now()) throw new HttpError(401, "oidc-expired", "Bearer token is expired");
  };
  const currentRole = async (dbName: string) => {
    try {
      return await deps.readMember({ subject: user.subject, dbName, namespace: env.SURREAL_NS });
    } catch {
      return "unknown";
    }
  };
  // 待绑定邀请：登记行按 email 落在名单里但 subject 未绑（受邀未激活的常态）。
  // 绑定必须仍走 switchWorkspace 的完整校验（邮件匹配、空 subject、配额资格、停用拒绝），
  // 本流程不复制绑定逻辑、不放松 member-recheck「查不到就算已移除」的安全语义。
  // 这个结果只控制行的提示；它不是授权，不能替代切库与独立的现时成员证明。
  const inspectPending = async (item: WorkspaceListItem) => {
    if (user.raw.email_verified !== true || !user.email || !deps.workspaceScope.inspectPendingInvite) return "unverifiable";
    try {
      return await deps.workspaceScope.inspectPendingInvite({
        subject: user.subject, email: user.email, emailVerified: true, dbName: item.dbName, workspaceSlug: item.slug,
      });
    } catch { return "unverifiable"; }
  };
  const classifyPendingFailure = async (item: WorkspaceListItem) => {
    const state = await inspectPending(item);
    if (state === "member-missing") throw inactive();
    if (state === "unverifiable") throw unreadable();
  };
  const bindPendingInvite = async (dbName: string): Promise<SurrealTokenScope | null> => {
    if (!user.email) return null;
    try {
      const result = await deps.workspaceScope.switchWorkspace({
        subject: user.subject, email: user.email, dbName,
        emailVerified: user.raw.email_verified === true,
      });
      if (result.kind === "switched" && result.scope.db === dbName) return result.scope;
    } catch {
      // 绑定读取失败按未绑定处理——后面的核验仍按原语义拒绝或报 unavailable
    }
    return null;
  };
  /**
   * 核验当前成员。返回 changed：核验过程中登记角色被纠正（如管理员已被降级），
   * 意味着票面角色失真——调用方不得沿用旧票。
   * allowBind: false 为严格模式（换票后复核）：不再尝试绑定，角色不一致即拒绝——
   * 新签发后的第二次核验不能再接受角色变化，否则纠正循环可以无限放大权限。
   */
  const verifyCurrentMember = async (scope: SurrealTokenScope, item: WorkspaceListItem, opts?: { allowBind?: boolean }): Promise<{ changed: boolean }> => {
    const allowBind = opts?.allowBind !== false;
    let state = await currentRole(scope.db);
    let expected = scope.ac;
    let changed = false;
    if (state !== expected && allowBind) {
      const bound = await bindPendingInvite(scope.db);
      if (bound) {
        expected = bound.ac;
        state = await currentRole(scope.db);
        if (bound.ac !== scope.ac) changed = true;
      }
    }
    if (allowBind && state !== expected && item.pending) await classifyPendingFailure(item);
    if (state === "unknown") {
      // 甄别「登记有效但库内已停用/不存在」与「暂时读不出」：前者明确告知，不让用户一直重试。
      if (!item.pending || !allowBind) {
        try {
          const probe = await deps.workspaceScope.resolveStartupChoice({
            subject: user.subject, dbName: scope.db, workspaceSlug: item.slug,
          });
          if (probe.kind === "member-missing") {
            throw inactive();
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
        }
      }
      throw unreadable();
    }
    if (state !== expected) throw forbidden();
    assertUnexpired();
    return { changed };
  };
  const { workspaces, canCreate } = await deps.workspaceScope.listWorkspaces({ subject: user.subject, email: user.raw.email_verified === true ? user.email : undefined });
  let target = workspaceSlug !== undefined
    ? workspaces.find(workspace => workspace.slug === workspaceSlug)
    : workspaces.find(workspace => workspace.dbName === user.raw.db) ?? workspaces[0];

  if (listOnly || recheckSlug !== undefined || (workspaceSlug === undefined && workspaces.length > 1)) {
    // Bounded fan-out; a picker row must pass the same live local-member proof as the selected target.
    // A row recheck reads the current subject’s index first, touches only the selected database, and never enters it.
    const checked: Array<WorkspaceListItem | undefined> = [];
    const slugCounts = new Map<string, number>();
    for (const item of workspaces) slugCounts.set(item.slug, (slugCounts.get(item.slug) ?? 0) + 1);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, workspaces.length) }, async () => {
      while (i < workspaces.length) {
        const index = i++;
        const item = workspaces[index]!;
        if (recheckSlug !== undefined && item.slug !== recheckSlug) continue;
        if (slugCounts.get(item.slug) !== 1 || !isWorkspaceScopeTarget(item.dbName)) continue;
        try {
          // 待加入邀请只读展示——列名单不写任何数据（绑定会改写登记行和
          // last_selected_at，打乱默认工作区顺序）；用户选中后才在切库路径绑定。
          if (item.pending) {
            const pending = await inspectPending(item);
            checked[index] = pending === "pending" ? item : {
              ...item, availability: pending === "member-missing" ? "inactive" : "unverifiable",
            };
            continue;
          }
          const proof = await deps.workspaceScope.resolveStartupChoice({
            subject: user.subject, dbName: item.dbName, workspaceSlug: item.slug,
          });
          if (proof.kind === "active" && proof.scope.db === item.dbName && proof.scope.ac === item.role) {
            checked[index] = item;
          } else if (proof.kind === "member-missing") {
            // 登记有效、库内用户已停用或不存在：不是暂时故障，重试无意义。
            checked[index] = { ...item, availability: "inactive" };
          } else {
            // forbidden/drift：配额门态或漂移——按暂时无法核验处理，可单独重查。
            checked[index] = { ...item, availability: "unverifiable" };
          }
        } catch {
          // 单库读取失败不拖垮整份名单：标明后可单独重查。
          checked[index] = { ...item, availability: "unverifiable" };
        }
      }
    }));
    assertUnexpired();
    const choices = checked.filter((item): item is WorkspaceListItem => item !== undefined);
    if (listOnly || recheckSlug !== undefined || choices.length > 1) return { kind: "choices", workspaces: choices };
    target = choices[0] && choices[0].availability === undefined && !choices[0].pending ? choices[0] : undefined;
    if (!target && choices.length === 1 && choices[0]) {
      // 唯一工作区也无法核验/已停用：仍把状态交给前端展示，不裸 503。
      return { kind: "choices", workspaces: choices };
    }
  }

  if (!target) {
    if (workspaceSlug !== undefined) throw forbidden();
    assertUnexpired();
    return { kind: "empty", canCreate };
  }
  if (!isWorkspaceScopeTarget(target.dbName)) throw forbidden();
  const onlyRowFailed = (): WorkspaceStartupResponse => {
    if (workspaceSlug !== undefined || workspaces.length !== 1) throw unreadable();
    assertUnexpired();
    // 第一次默认直达也要给出已知的这一行。按钮只读重查，不重放上次选择。
    return { kind: "choices", workspaces: [{ ...target!, availability: "unverifiable" }] };
  };
  let oldScope: SurrealTokenScope = { db: target.dbName, ac: target.role };
  if ((viewerPolicyEnabled(target.slug) || target.upgradeHold) && !target.pending) {
    const current = await deps.workspaceScope.resolveStartupChoice({
      subject: user.subject, dbName: target.dbName, workspaceSlug: target.slug,
    }).catch(() => null);
    if (current === null || current.kind === "forbidden") return onlyRowFailed();
    if (current.kind === "member-missing") throw inactive();
    oldScope = current.scope;
  }
  if (hasScope(user.raw, oldScope)) {
    // 已有目标票依然查本库的当前成员；不重签、不触碰 last_selected_at。
    // Do not pass through the renewal-only admin/quota policy. The current intra-workspace
    // ticket is not exchanged here; the existing write-state and read-only rules still apply.
    let verdict;
    try { verdict = await verifyCurrentMember(oldScope, target); }
    catch (error) {
      if (error instanceof HttpError && error.code === "workspace-startup-membership-unavailable") return onlyRowFailed();
      throw error;
    }
    if (!verdict.changed) return { kind: "selected", target, ticket: null };
    // 角色已纠正（如管理员被降级）：旧票角色失真，不得沿用——落到重签路径发新角色的票。
  }
  let result;
  try {
    result = await deps.workspaceScope.switchWorkspace({
      subject: user.subject, email: user.email, workspaceSlug: target.slug,
      emailVerified: user.raw.email_verified === true,
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return onlyRowFailed();
  }
  if (result.kind === "forbidden") throw forbidden();
  if (result.kind === "drift") {
    // 无目标票的直达与已带票的直达使用同一终态分类；不为已停用/缺失成员签发票据。
    if (target.pending) await classifyPendingFailure(target);
    else {
      const proof = await deps.workspaceScope.resolveStartupChoice({
        subject: user.subject, dbName: target.dbName, workspaceSlug: target.slug,
      }).catch(() => null);
      if (!proof) return onlyRowFailed();
      if (proof.kind === "member-missing") throw inactive();
    }
    throw drift();
  }
  if (result.scope.db !== target.dbName) throw drift();

  let token;
  let issued;
  try {
    token = await deps.idp.updateUserScope({ subjectToken: user.rawToken, scope: result.scope });
    issued = await deps.verifyIssued(token.accessToken);
  } catch (error) {
    throw new HttpError(502, "idp-scope-exchange-failed", "IdP token scope exchange failed",
      error instanceof OidcUpstreamError ? error.details : undefined);
  }
  if (!hasScope(issued, result.scope) || issued.sub !== user.subject || issued.iss !== user.raw.iss
    || typeof issued.exp !== "number" || !Number.isFinite(issued.exp) || issued.exp <= now() || issued.exp > exp) {
    throw invalidTicket();
  }
  // When the IdP call was in flight, membership might have changed. The short ticket
  // only leaves the origin if the independently read live workspace role still agrees.
  // 严格模式：新签发后的第二次核验不接受角色再变化（不再绑定、不再纠正）。
  await verifyCurrentMember(result.scope, target, { allowBind: false });
  if (viewerPolicyEnabled(target.slug) || target.upgradeHold || result.scope.viewerPolicy) {
    const current = await deps.workspaceScope.resolveStartupChoice({ subject: user.subject, dbName: target.dbName, workspaceSlug: target.slug });
    if (current.kind !== "active" || current.scope.ac !== result.scope.ac || scopeDatabaseRole(current.scope) !== scopeDatabaseRole(result.scope)) throw drift();
  }
  if (issued.exp <= now()) throw invalidTicket();
  return { kind: "selected", target: { ...target, role: result.scope.ac }, ticket: token };
}
