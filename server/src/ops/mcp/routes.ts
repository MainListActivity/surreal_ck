import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z, ZodError } from "zod";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppBindings } from "../../hono-types";
import { HttpError } from "../../http-error";
import { env } from "../../env";
import { requirePlatformOperator } from "../operator-auth";
import {
  ContentServiceError,
  type ContentOperator,
  type PlatformContentService,
} from "../../content/service";
import {
  ActivationSummaryService,
  ActivationSummaryServiceError,
} from "../../activation-summary/service";
import { OpsFollowUpService, OpsFollowUpServiceError } from "../../ops-follow-up/service";
import { OpsProposalService, OpsProposalServiceError, type OpsProposalActor } from "../../ops-proposal/service";
import { OpsAutonomyService, OpsAutonomyError } from "../../ops-autonomy/service";
import { OpsRunService, OpsRunError } from "../../ops-run/service";
import { TestKitService, TestKitError } from "../../test-kit/service";

const MCP_SCOPES = [
  "content.read",
  "content.submit",
  "content.publish",
  "content.withdraw",
  "content.restore",
  "content.source.manage",
  "activation.summary.read",
  "activation.followup.read",
  "activation.followup.write",
  "activation.proposal.read",
  "activation.proposal.submit",
  "activation.proposal.review",
  "activation.proposal.execute",
  "activation.proposal.takeover",
  "activation.autonomy.read",
  "activation.autonomy.manage",
  "test.provision",
] as const;

const toolInputSchema = z.record(z.string(), z.unknown());

function jsonSafe(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ error: { code: "serialization_error", message: "工具结果无法序列化" } });
  }
}

function toolError(error: unknown) {
  const payload =
    error instanceof ContentServiceError
      ? {
          error: {
            code: error.code,
            message: error.message,
            ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
          },
        }
      : error instanceof ActivationSummaryServiceError
        ? { error: { code: error.code, message: error.message } }
      : error instanceof OpsFollowUpServiceError
        ? { error: { code: error.code, message: error.message } }
      : error instanceof OpsProposalServiceError
        ? { error: { code: error.code, message: error.message } }
      : error instanceof OpsAutonomyError
        ? { error: { code: error.code, message: error.message } }
      : error instanceof OpsRunError
        ? { error: { code: error.code, message: error.message } }
      : error instanceof TestKitError
        ? { error: { code: error.code, message: error.message, ...(error.retryable ? { status: 409, details: { retryable: true } } : {}) } }
      : error instanceof ZodError
        ? {
            error: {
              code: "invalid_request",
              message: "工具输入不符合数据契约",
              details: { issues: error.issues },
            },
          }
        : {
            error: { code: "internal", message: "工具执行失败" },
          };

  return {
    isError: true,
    content: [{ type: "text" as const, text: jsonSafe(payload) }],
    structuredContent: payload,
  };
}

function toolSuccess(value: unknown) {
  return {
    content: [{ type: "text" as const, text: jsonSafe(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

export function protectedResourceMetadata({
  authorizationServer,
  resource,
}: Readonly<{ authorizationServer: string; resource: string }>) {
  return {
    resource,
    authorization_servers: [authorizationServer],
    // Some MCP clients use only the resource metadata to build the request.
    // The CK authorization server requires openid alongside the MCP scopes.
    scopes_supported: ["openid", ...MCP_SCOPES],
    bearer_methods_supported: ["header"],
  };
}

function publicRequestUrl(input: Readonly<{
  requestUrl: string;
  forwardedHost?: string;
  forwardedProto?: string;
}>): URL {
  const url = new URL(input.requestUrl);
  const forwardedHost = input.forwardedHost?.split(",", 1)[0]?.trim();
  const forwardedProto = input.forwardedProto?.trim().toLowerCase();
  if (
    forwardedHost !== undefined &&
    /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/u.test(forwardedHost) &&
    (forwardedProto === "http" || forwardedProto === "https")
  ) {
    url.host = forwardedHost;
    url.protocol = `${forwardedProto}:`;
  }
  return url;
}

function resourceMetadataUrl(input: Readonly<{
  requestUrl: string;
  forwardedHost?: string;
  forwardedProto?: string;
}>): string {
  const url = publicRequestUrl(input);
  return `${url.origin}/api/ops/.well-known/oauth-protected-resource`;
}

function mcpResourceUrl(input: Readonly<{
  requestUrl: string;
  forwardedHost?: string;
  forwardedProto?: string;
}>): string {
  const url = publicRequestUrl(input);
  url.pathname = "/api/ops/mcp";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function withMcpBearerChallenge(
  middleware: MiddlewareHandler<AppBindings>,
  metadataUrl: (input: {
    requestUrl: string;
    forwardedHost?: string;
    forwardedProto?: string;
  }) => string,
): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    try {
      await middleware(c, next);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        c.header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${metadataUrl({
            requestUrl: c.req.url,
            forwardedHost:
              c.req.header("x-surreal-ck-public-host") ?? c.req.header("x-forwarded-host"),
            forwardedProto:
              c.req.header("x-surreal-ck-public-proto") ?? c.req.header("x-forwarded-proto"),
          })}"`,
        );
      }
      throw error;
    }
  };
}

function buildServer(
  service: PlatformContentService,
  operator: ContentOperator & OpsProposalActor,
  activationSummaryService?: ActivationSummaryService,
  opsFollowUpService?: OpsFollowUpService,
  opsProposalService?: OpsProposalService,
  opsAutonomyService?: OpsAutonomyService,
  opsRunService?: OpsRunService,
  testKitService?: TestKitService,
  testKitOnly = false,
): McpServer {
  const server = new McpServer(
    { name: "surreal-ck-platform-content", version: "1.0.0" },
    {
      capabilities: { tools: { listChanged: false } },
      instructions:
        (testKitOnly ? "" : "平台内容维护工具。先 get_data_contract，提交后先 inspect_batch，再由人工审阅结果决定 publish_batch。")
        + "测试物料（需 test.provision）：先 test_kit_rules 看规则，test_kit_provision 开新测试账号并拿一次性激活链接（浏览器打开设密码），"
        + "processing 时用同一 email 调 test_kit_status；test_kit_add_member 把测试账号加进测试 workspace；"
        + "test_kit_list 查自己开的账号，未到期测试账号可用 test_kit_reissue_login 重签登录，用完 test_kit_purge 清理；到期会告警要求人工 purge，受保护夹具必须显式 force=true 才能清理。",
    },
  );

  if (testKitOnly) {
    if (testKitService) registerTestKitTools(testKitService);
    return server;
  }

  server.registerTool(
    "get_data_contract",
    {
      title: "获取内容数据契约",
      description: "返回平台内容五工具的版本、来源与限制。",
      inputSchema: toolInputSchema,
    },
    async (args) => {
      try {
        if (operator.kind === "agent") throw new OpsAutonomyError("out_of_scope", "该工具不在 agent 自治动作范围内");
        return toolSuccess(await service.getDataContract(operator, args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  if (activationSummaryService) {
    server.registerTool(
      "list_activation_summaries",
      {
        title: "列出团队启用摘要",
        description: "稳定分页读取工作区管理员主动共享的最小启用摘要。v2 保留指标状态、持久证据来源、固定分母、时区周期与更新时间；未知、不适用、未完成、失败和结果待核实不得合并。摘要为团队提供，不用于计费或权限判断。",
        inputSchema: toolInputSchema,
      },
      async (args) => {
        try {
          const limit = typeof args.limit === "number" ? args.limit : undefined;
          const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
          return toolSuccess(await activationSummaryService.list(operator, { limit, cursor }));
        } catch (error) {
          return toolError(error);
        }
      },
    );
    server.registerTool(
      "get_activation_summary",
      {
        title: "读取团队启用摘要",
        description: "按摘要 ID 读取同一运营服务中的授权摘要详情，并按 source、period、updatedAt 解释 v2 指标口径与新鲜度。",
        inputSchema: toolInputSchema,
      },
      async (args) => {
        try {
          if (typeof args.summaryId !== "string" || args.summaryId.length === 0) {
            throw new ActivationSummaryServiceError("invalid_request", "summaryId 必填");
          }
          return toolSuccess(await activationSummaryService.get(operator, args.summaryId));
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (opsFollowUpService) {
    server.registerTool(
      "list_activation_opportunities",
      {
        title: "列出启用支持机会",
        description: "稳定分页列出从未撤回、新鲜且结论明确的授权摘要派生的内部支持机会。未知或陈旧摘要不会被当作流失事实。",
        inputSchema: toolInputSchema,
      },
      async (args) => {
        try {
          return toolSuccess(await opsFollowUpService.listOpportunities(operator, {
            limit: typeof args.limit === "number" ? args.limit : undefined,
            cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          }));
        } catch (error) { return toolError(error); }
      },
    );
    server.registerTool(
      "list_follow_ups",
      { title: "列出内部跟进队列", description: "稳定分页列出内部跟进事项；摘要撤回后只返回最小历史并标记来源不可用。", inputSchema: toolInputSchema },
      async (args) => {
        try {
          return toolSuccess(await opsFollowUpService.listFollowUps(operator, {
            limit: typeof args.limit === "number" ? args.limit : undefined,
            cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          }));
        } catch (error) { return toolError(error); }
      },
    );
    server.registerTool(
      "create_follow_up",
      { title: "创建内部跟进事项", description: "按机会稳定身份创建或去重内部事项，不发送任何外部消息。", inputSchema: toolInputSchema },
      async (args) => {
        try {
          if (typeof args.opportunityId !== "string" || typeof args.idempotencyKey !== "string" || (args.dueCheckAt !== null && args.dueCheckAt !== undefined && typeof args.dueCheckAt !== "string")) throw new OpsFollowUpServiceError("invalid_request", "opportunityId 与 idempotencyKey 必填");
          return toolSuccess(await opsFollowUpService.create(operator, { opportunityId: args.opportunityId, dueCheckAt: typeof args.dueCheckAt === "string" ? args.dueCheckAt : null, idempotencyKey: args.idempotencyKey }));
        } catch (error) { return toolError(error); }
      },
    );
    server.registerTool(
      "claim_follow_up",
      { title: "认领内部跟进事项", description: "用预期版本和有期限租约认领事项；竞争者只能有一个成功。", inputSchema: toolInputSchema },
      async (args) => {
        try {
          if (typeof args.followUpId !== "string" || typeof args.expectedVersion !== "number" || typeof args.leaseSeconds !== "number" || typeof args.idempotencyKey !== "string") throw new OpsFollowUpServiceError("invalid_request", "认领参数不完整");
          return toolSuccess(await opsFollowUpService.claim(operator, { followUpId: args.followUpId, expectedVersion: args.expectedVersion, leaseSeconds: args.leaseSeconds, idempotencyKey: args.idempotencyKey }));
        } catch (error) { return toolError(error); }
      },
    );
    server.registerTool(
      "update_follow_up",
      { title: "更新内部跟进事项", description: "仅当前有效租约持有人可按预期版本更新状态、到期检查时间和结果。", inputSchema: toolInputSchema },
      async (args) => {
        try {
          const status = args.status;
          if (typeof args.followUpId !== "string" || typeof args.expectedVersion !== "number" || (status !== "waiting" && status !== "resolved" && status !== "dismissed") || typeof args.idempotencyKey !== "string") throw new OpsFollowUpServiceError("invalid_request", "更新参数不完整");
          return toolSuccess(await opsFollowUpService.update(operator, {
            followUpId: args.followUpId,
            expectedVersion: args.expectedVersion,
            status,
            dueCheckAt: typeof args.dueCheckAt === "string" ? args.dueCheckAt : null,
            result: typeof args.result === "string" ? args.result : null,
            idempotencyKey: args.idempotencyKey,
          }));
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (opsProposalService) {
    server.registerTool("list_ops_proposals", {
      title: "列出运营建议", description: "稳定分页读取待审阅建议及真实执行结果。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsProposalService.list(operator, { limit: typeof args.limit === "number" ? args.limit : undefined, cursor: typeof args.cursor === "string" ? args.cursor : undefined })); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("get_ops_proposal", {
      title: "读取运营建议", description: "读取建议动作、依据、审阅状态和实际工具结果。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.proposalId !== "string") throw new OpsProposalServiceError("invalid_request", "proposalId 必填");
        return toolSuccess(await opsProposalService.get(operator, args.proposalId));
      } catch (error) { return toolError(error); }
    });
    server.registerTool("submit_ops_proposal", {
      title: "提交运营建议", description: "只允许提议现有内部跟进动作；提交不执行。agentId 仅从已验证 token 的 act claim 获取。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsProposalService.submit(operator, args)); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("review_ops_proposal", {
      title: "人工审阅运营建议", description: "绑定建议版本及动作摘要审批或拒绝；审批本身不执行。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.proposalId !== "string" || typeof args.expectedVersion !== "number" || typeof args.actionDigest !== "string" || (args.decision !== "approve" && args.decision !== "reject") || typeof args.reason !== "string" || typeof args.idempotencyKey !== "string") throw new OpsProposalServiceError("invalid_request", "审阅参数不完整");
        return toolSuccess(await opsProposalService.review(operator, { proposalId: args.proposalId, expectedVersion: args.expectedVersion, actionDigest: args.actionDigest, decision: args.decision, reason: args.reason, idempotencyKey: args.idempotencyKey }));
      } catch (error) { return toolError(error); }
    });
    server.registerTool("execute_ops_proposal", {
      title: "执行已审批运营建议", description: "重新验证版本、来源和当前 capability，仅执行受限内部跟进动作。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.proposalId !== "string" || typeof args.expectedVersion !== "number" || typeof args.idempotencyKey !== "string") throw new OpsProposalServiceError("invalid_request", "执行参数不完整");
        return toolSuccess(await opsProposalService.execute(operator, { proposalId: args.proposalId, expectedVersion: args.expectedVersion, idempotencyKey: args.idempotencyKey }));
      } catch (error) { return toolError(error); }
    });
    server.registerTool("takeover_follow_up", {
      title: "人工接管内部事项", description: "人工按事项版本覆盖旧租约，旧认领和基于旧版本的建议立即失效。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.followUpId !== "string" || typeof args.expectedVersion !== "number" || typeof args.leaseSeconds !== "number" || typeof args.reason !== "string" || typeof args.idempotencyKey !== "string") throw new OpsProposalServiceError("invalid_request", "接管参数不完整");
        return toolSuccess(await opsProposalService.takeover(operator, { followUpId: args.followUpId, expectedVersion: args.expectedVersion, leaseSeconds: args.leaseSeconds, reason: args.reason, idempotencyKey: args.idempotencyKey }));
      } catch (error) { return toolError(error); }
    });
  }

  if (opsFollowUpService && opsProposalService) {
    server.registerTool("verify_ops_action", {
      title: "核实待完成内部动作", description: "按调用者和稳定幂等键只读核实已落库结果；未找到时返回 null。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.tool !== "string" || typeof args.idempotencyKey !== "string") throw new OpsRunError("invalid_request", "动作和幂等键必填");
        const { tool, ...request } = args;
        if (tool === "submit_ops_proposal") return toolSuccess({ item: await opsProposalService.verifySubmittedAction(operator, request) });
        if (tool === "create_follow_up" || tool === "claim_follow_up" || tool === "update_follow_up") {
          const action = tool === "create_follow_up" ? "follow_up.create" : tool === "claim_follow_up" ? "follow_up.claim" : "follow_up.update";
          return toolSuccess({ item: await opsFollowUpService.verifyAction(operator, action, request) });
        }
        throw new OpsRunError("invalid_request", "不支持的动作");
      } catch (error) { return toolError(error); }
    });
  }

  if (opsAutonomyService) {
    server.registerTool("list_agent_policies", {
      title: "列出 agent 自治授权", description: "真人运营人员查看工作区动作白名单与暂停状态。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsAutonomyService.list(operator, typeof args.agentSubject === "string" ? args.agentSubject : undefined)); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("list_agent_policy_history", {
      title: "读取自治授权历史", description: "读取配置、暂停、恢复和撤权审计。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsAutonomyService.history(operator, typeof args.policyId === "string" ? args.policyId : undefined)); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("configure_agent_policy", {
      title: "配置 agent 工作区动作范围", description: "仅真人可配置，且不能授予双方均未持有的能力。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsAutonomyService.configure(operator, args)); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("change_agent_policy_status", {
      title: "暂停、恢复或撤销 agent 自治", description: "实时变更该工作区动作策略；已完成动作不回滚。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        const status = args.status;
        if (typeof args.policyId !== "string" || typeof args.expectedVersion !== "number" || (status !== "active" && status !== "paused" && status !== "revoked") || typeof args.reason !== "string" || typeof args.idempotencyKey !== "string") throw new OpsAutonomyError("invalid_request", "状态参数不完整");
        return toolSuccess(await opsAutonomyService.changeStatus(operator, { policyId: args.policyId, expectedVersion: args.expectedVersion, status, reason: args.reason, idempotencyKey: args.idempotencyKey }));
      } catch (error) { return toolError(error); }
    });
  }

  if (opsRunService) {
    server.registerTool("get_agent_run_checkpoint", {
      title: "读取自身运行检查点", description: "按工作区和运行键恢复 agent 检查点；暂停后不可继续读取。", inputSchema: toolInputSchema,
    }, async (args) => {
      try {
        if (typeof args.workspaceSlug !== "string" || typeof args.runKey !== "string") throw new OpsRunError("invalid_request", "工作区和运行键必填");
        return toolSuccess({ item: await opsRunService.get(operator, args.workspaceSlug, args.runKey) });
      } catch (error) { return toolError(error); }
    });
    server.registerTool("save_agent_run_checkpoint", {
      title: "保存自身运行检查点", description: "用版本前提持久化游标、待核实动作和重试状态；不代表业务动作已成功。", inputSchema: toolInputSchema,
    }, async (args) => {
      try { return toolSuccess(await opsRunService.save(operator, args)); }
      catch (error) { return toolError(error); }
    });
    server.registerTool("list_agent_runs", {
      title: "查看 agent 运行进度", description: "真人运营人员查看最新运行、失败和待人工处理状态。", inputSchema: toolInputSchema,
    }, async () => {
      try { return toolSuccess(await opsRunService.list(operator)); }
      catch (error) { return toolError(error); }
    });
  }

  server.registerTool(
    "search_content",
    {
      title: "检索已发布内容",
      description: "按关键词、内容类型、来源、案号或发布状态检索平台内容。",
      inputSchema: toolInputSchema,
    },
    async (args) => {
      try {
        if (operator.kind === "agent") throw new OpsAutonomyError("out_of_scope", "该工具不在 agent 自治动作范围内");
        return toolSuccess(await service.searchContent(operator, args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "submit_batch",
    {
      title: "提交清洗后的内容批次",
      description: "提交成品法规或公开裁判文书批次，服务端进行严格校验、去重和幂等处理。",
      inputSchema: toolInputSchema,
    },
    async (args) => {
      try {
        if (operator.kind === "agent") throw new OpsAutonomyError("out_of_scope", "该工具不在 agent 自治动作范围内");
        return toolSuccess(await service.submitBatch(operator, args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "inspect_batch",
    {
      title: "审阅内容批次",
      description: "读取批次校验修订、逐条问题和发布前提；不能代替人工审阅。",
      inputSchema: toolInputSchema,
    },
    async (args) => {
      try {
        if (operator.kind === "agent") throw new OpsAutonomyError("out_of_scope", "该工具不在 agent 自治动作范围内");
        return toolSuccess(await service.inspectBatchResponse(operator, args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "publish_batch",
    {
      title: "发布经过审阅的内容",
      description: "按 validationRevision 和明确 entryKeys 发布、修订、撤回或恢复内容。",
      inputSchema: toolInputSchema,
    },
    async (args) => {
      try {
        if (operator.kind === "agent") throw new OpsAutonomyError("out_of_scope", "该工具不在 agent 自治动作范围内");
        return toolSuccess(await service.publishBatch(operator, args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  if (testKitService) registerTestKitTools(testKitService);
  return server;

  function registerTestKitTools(testKitService: TestKitService) {
    const testKitTool = (
      name: string,
      title: string,
      description: string,
      run: (args: Record<string, unknown>) => Promise<unknown>,
    ) => server.registerTool(name, { title, description, inputSchema: toolInputSchema }, async (args) => {
      try {
        return toolSuccess(await run(args));
      } catch (error) {
        return toolError(error);
      }
    });
    testKitTool("test_kit_rules", "测试物料规则",
      "只读：返回测试物料自助是否启用、允许的邮箱正则、每个 agent 未到期账号上限、有效期天数、套餐与 AI 额度。连接器授权后先调它确认可用。",
      async () => testKitService.rules(operator));
    testKitTool("test_kit_provision", "开通测试账号",
      "新建一个测试账号：IdP 用户 + trial workspace + 100 AI 额度，登记为默认 48 小时到期的测试主体（可传 ttlHours 缩短至 1–48 整数小时），并一次性返回激活链接（浏览器打开设置密码；接口不经手密码）。"
      + "入参 email（须匹配规则里的邮箱正则、从未用过；一个邮箱 = 一个账号，重复调用同一 email 是幂等的）、displayName、workspaceSlug（小写 kebab-case、未被占用）、可选 workspaceName。"
      + "可选 trialReady=true：试用就绪模式——不建工作区/额度，只交付「已激活可登录、有试用资格、零工作区」的用户（前端 CreateWorkspaceDialog 开通流程实测用）。"
      + "返回 status=processing 时稍后用同一 email 调 test_kit_status。",
      (args) => testKitService.provision(operator, args));
    testKitTool("test_kit_status", "查询测试账号开通进度",
      "入参 email。开通完成后登记测试主体，并一次性收取激活链接（已收取过则为 null）；失败或中断的开通清理后返回 failed，该邮箱作废。返回 cleanup_failed 时撤销未完成、自动重试已停止，请联系管理员。",
      (args) => testKitService.status(operator, args));
    testKitTool("test_kit_list", "列出我开的测试账号",
      "只列本 agent 经 test_kit_provision 开通的测试账号：subject、email、到期时间、所在 workspace。已清理的账号不再出现在列表里；要确认某个邮箱是否已清理，用 test_kit_status，返回 code=purged 表示已清理且该邮箱作废不可复用。",
      async () => testKitService.list(operator));
    testKitTool("test_kit_inspect", "盘点测试账号工作区",
      "只读。入参 subject。盘点本 agent 开的测试主体：脱敏邮箱、purge 步骤/错误、名下 workspace 元数据、成员索引计数、业务库各表行数、计费账户计数与支付/认领关联计数；不返回业务行内容、附件字节、链接 token 或完整邮箱。运营登记等非 test-kit 来源主体不属于任何 agent，只有显式 includeUnowned=true 时才可按同一脱敏口径只读盘点；此时 subject 可给唯一前 8 位以上前缀。用于 purge 前确认不是真实客户数据。",
      (args) => testKitService.inspect(operator, args));
    testKitTool("test_kit_add_member", "把测试账号加入测试 workspace",
      "入参 workspaceSlug、email、可选 isAdmin（默认 false）、displayName。被加入的 email 通常是本 agent 开的未到期测试账号；在本 agent 自己拥有的测试 workspace 中，也可是符合邮箱规则的全新别名——复制邀请新建的 IdP 用户会登记为本 agent 的测试主体，便于 purge。既有非测试账号不会被收养。workspace 必须由本 agent 开的账号或运营登记的测试账号拥有（后者只能加既有测试账号为普通成员）。被加入者首次登录后按邮箱绑定。",
      (args) => testKitService.addMember(operator, args));
    testKitTool("test_kit_reissue_login", "重新签发测试登录链接",
      "仅限本 agent 已开通并激活、未到期、非受保护的 test-kit 测试账号。入参 subject 与同一浏览器正常 ck 登录页 URL 中的 login_challenge（参数名 loginChallenge）。短期、一次性、替换上一个测试登录链接并写审计。只在原浏览器打开结果，勿复制给其他人或写日志；不延长账号有效期。",
      (args) => testKitService.reissueLogin(operator, args));
    testKitTool("test_kit_renew", "续期测试账号",
      "入参 subject。把本 agent 开的测试账号（含其名下测试 workspace）到期时间顺延 48 小时；已配置的长效监控夹具继续使用独立的续期策略。",
      (args) => testKitService.renew(operator, args));
    testKitTool("test_kit_purge", "立即清理测试账号",
      "不可逆：删除本 agent 开的测试账号的登记与成员索引，并整库删除它自己拥有的 workspace（它加入的别人的 workspace 保留）。入参 subject 与 confirm=\"purge <subject>\"。受保护夹具默认拒绝；确需销毁时必须额外显式传 force=true。非 qa.maplayer.top 邮箱主体可显式传 preserveIdpUser=true：只保留 IdP 登录用户，数据照清，并写不可变审计。成功返回 {subject, workspacesPurged, workspacesSkipped}；对已清理过的账号重复调用返回 {subject, alreadyPurged:true, ...}，是幂等结果不是报错。全量预检遇外部成员或保全时返回 skipReason，不改邀请或登记。认领后失败保留原清单与登记，重调会核对并继续；只有库与索引都确认清空才写完成回执。",
      (args) => testKitService.purge(operator, args));
    testKitTool("test_kit_purge_native_chat_test", "清理过期 native-chat-test 测试主体",
      "不可逆。受控入口只接受 origin=native-chat-test 且已过期的测试登记主体；未登记、未过期或其他来源一律拒绝。入参 subject 与 confirm=\"purge <subject>\"。数据照清但默认保留 IdP 登录用户并写不可变审计；若计费账户存在支付/认领关联记录则拒绝继续。",
      (args) => testKitService.purgeNativeChatTest(operator, args));
  }
}

export function createContentMcpRoutes(input: Readonly<{
  service: PlatformContentService;
  activationSummaryService?: ActivationSummaryService;
  opsFollowUpService?: OpsFollowUpService;
  opsProposalService?: OpsProposalService;
  opsAutonomyService?: OpsAutonomyService;
  opsRunService?: OpsRunService;
  testKitService?: TestKitService;
  resourceUri?: string;
  authorizationServer?: string;
  requireOperator?: MiddlewareHandler<AppBindings>;
}>) {
  const authorizationServer = input.authorizationServer ?? env.OIDC_ISSUER;
  const authenticate = withMcpBearerChallenge(
    input.requireOperator ?? requirePlatformOperator(),
    resourceMetadataUrl,
  );
  const app = new Hono<AppBindings>();

  const resourceForRequest = (requestUrl: string, forwardedHost?: string, forwardedProto?: string) =>
    input.resourceUri ?? mcpResourceUrl({ requestUrl, forwardedHost, forwardedProto });

  app.get("/api/ops/.well-known/oauth-protected-resource", (c) =>
    c.json(
      protectedResourceMetadata({
        authorizationServer,
        resource: resourceForRequest(
          c.req.url,
          c.req.header("x-surreal-ck-public-host") ?? c.req.header("x-forwarded-host"),
          c.req.header("x-surreal-ck-public-proto") ?? c.req.header("x-forwarded-proto"),
        ),
      }),
    ),
  );
  app.get("/api/ops/mcp/.well-known/oauth-protected-resource", (c) =>
    c.json(
      protectedResourceMetadata({
        authorizationServer,
        resource: resourceForRequest(
          c.req.url,
          c.req.header("x-surreal-ck-public-host") ?? c.req.header("x-forwarded-host"),
          c.req.header("x-surreal-ck-public-proto") ?? c.req.header("x-forwarded-proto"),
        ),
      }),
    ),
  );

  app.options("/api/ops/mcp", (c) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID");
    c.header("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id");
    return c.body(null, 204);
  });

  app.all("/api/ops/mcp", authenticate, async (c) => {
    const operator = c.var.platformOperator;
    if (!operator) {
      throw new HttpError(403, "platform-operator-required", "需要平台运营身份");
    }

    const tokenScopeClaim = c.var.user?.raw?.scope;
    const tokenScopes =
      typeof tokenScopeClaim === "string"
        ? new Set(tokenScopeClaim.split(/\s+/u).filter(Boolean))
        : null;
    const effectiveCapabilities =
      tokenScopes === null
        ? operator.kind === "agent" ? [] : operator.capabilities
        : operator.capabilities.filter((capability) => tokenScopes.has(capability));
    // 维护围栏注入此头部。它只能收窄权限，不能替代 OAuth 或增加权限。
    const testKitOnly = c.req.header("x-surreal-ck-maintenance") !== undefined;
    if (testKitOnly && (
      !input.testKitService
      || operator.kind !== "agent"
      || !effectiveCapabilities.includes("test.provision")
      || !env.PLATFORM_OPERATOR_TEST_AGENTS?.split(",").some((subject) => subject.trim() === operator.subject)
    )) {
      throw new HttpError(403, "maintenance-test-kit-only", "维护期间仅允许已配置的测试物料 agent");
    }
    const server = buildServer(input.service, {
      subject: operator.subject,
      kind: operator.kind,
      capabilities: effectiveCapabilities,
      agentId: operator.kind === "agent" ? operator.subject : c.var.user?.raw?.act && typeof c.var.user.raw.act === "object" && "sub" in c.var.user.raw.act && typeof c.var.user.raw.act.sub === "string" ? c.var.user.raw.act.sub : null,
    }, input.activationSummaryService, input.opsFollowUpService, input.opsProposalService, input.opsAutonomyService, input.opsRunService, input.testKitService, testKitOnly);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);

    try {
      const response = await transport.handleRequest(c.req.raw);
      response.headers.set("Access-Control-Allow-Origin", "*");
      response.headers.set(
        "Access-Control-Expose-Headers",
        "WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id",
      );
      return response;
    } finally {
      await server.close();
    }
  });

  return app;
}
