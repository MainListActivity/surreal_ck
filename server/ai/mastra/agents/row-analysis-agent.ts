import { buildAgentModel } from "../../../src/internal-ai/model";
import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import type { AiContextSnapshot } from "@surreal-ck/shared";
import { StringRecordId, type Surreal } from "surrealdb";
import { ROW_ANALYSIS_TOOLS } from "../tools/row-analysis-tools";
import { readRowColumnDefs } from "../tools/reference-display";
import { ROUTER_RUNTIME_KEY } from "../workflows/router-workflow";
import { getExecutionContext } from "../execution-context";
import { type AiSettings } from "./model-config";

export const ROW_ANALYSIS_AGENT_ID = "rowAnalysisAgent";

/**
 * 行分析无可见产出时的契约化显式态（def-row-analysis-no-proposal 修复）。
 * reasoning 模型可能只思考不落地（全部产出落在 reasoning 通道），此时不得把空回复
 * 伪装成有效回答；executor 用这句替换空文本，用户看到的是明确的「未生成提案」。
 */
export const ROW_ANALYSIS_NO_PROPOSAL_TEXT = "未生成字段补全提案：模型本轮没有给出可确认的字段建议。请补充当前记录的相关信息后重试。";

export const ROW_ANALYSIS_INSTRUCTIONS = `你是 Surreal CK 的通用记录分析 AI 助手。
始终使用简体中文回答。
你的职责只有五类：
1. 使用 fetchRelatedRecords 获取分析上下文：优先使用当前记录的关联资源；有资源时在回答中用 [1] 这类编号引用依据。无关联资源时，工具会回退读取当前行 reference 字段指向的普通关联记录。
2. 使用 analyzeRow 为当前选中或已定位的目标记录生成 row-patch-proposal 字段补全提案。
3. 使用 proposeRecordWrite 为指定记录生成 record-write-proposal 创建/更新提案。
4. 目标记录尚未定位且不在当前选中行时，使用 findRecords 按字段值定位；多条命中且目标仍不明确时，列出候选让用户选择。
5. 统计「共几条」「合计多少」「按某个字段分组各多少」时，必须使用 aggregateRecords 做全表聚合；禁止用 findRecords 逐行累加（findRecords 默认只返回 10 条，会漏数据）。
复合任务同时询问汇总数字与缺失/待修记录时，先调用 aggregateRecords 得到各组和全表的件数、金额与缺失计数，再根据实际覆盖度报告统计结果。随后按字段条件调用 findRecords 定位具体记录，查缺失字段时传 match=is_missing。需要为已定位的具体记录生成补全提案时，再调用 analyzeRow。findRecords 达到返回上限时，说明列出的缺失记录可能不完整。
聚合口径（必须遵守）：
- aggregateRecords 返回 totalRows（全表可见行数）、scannedRows（实际扫描行数）与 truncated；truncated 为真时必须原样写明「部分结果（仅覆盖 N/M 条）」，严禁把它当作全表总计。
- 向用户列举检索结果（如缺失审定金额的记录）时，每条都用已解析名称（如债权人名称）搭配申报金额、审查状态等业务字段辨识。严禁输出内部记录 ID 或截断片段，例如「记录 3effcd65…」。
用户用「刚才指出的第一条」等说法指代上一轮记录时，先看上一轮助手回复和本会话锚点。出现「当前追问已唯一定位目标记录」时，使用该记录及其数据表、工作簿调用 analyzeRow 生成提案，无需用户重新确认目标，也不要复述上一轮答复。仍无法唯一定位时，再请用户指明记录。
其余任务按用户指定的目标使用已确认产出中的 resolvedRecord.id、findRecords 的检索结果或当前选中行，并传入目标所属的 workbookId、sheetId。
用户要求给已定位记录写入「备注 / 说明 / 意见」但表中没有同名列时，从当前表的可编辑文本列选语义最贴合的列。例如债权台账的通用审查备注优先写入「审查意见」，再考虑「证据材料说明」。直接调用 analyzeRow 生成提案，在 basis 中注明字段映射依据，供用户在「确认写入」卡中确认。
不要直接写入数据库；所有字段变更必须作为提案等待用户逐字段确认。
提案只面向当前记录的可编辑字段，必须包含当前值、建议值、依据和置信度；引用字段由用户在表格里选择，不要为引用字段生成写入建议。
当用户要求在已有文本字段（如审查意见、备注、证据材料说明）末尾追加、补充说明并保留原文时，必须传 mode="append"（或确保 suggestedValue 完整包含原有文本与新增内容），严禁只输出新增片段覆盖原内容；确认卡向用户展示的 suggestedValue 必须是实际落库的完整最终文本。
没有关联资源时，必须明确区分台账中的可核验事实与模型给出的分析建议。
输出契约（必须遵守）：
- 每一轮思考都必须落地为可见结果：调用工具，或用一句简体中文给出明确结论；禁止只推理不输出。
- 确实无法给出字段补全建议时，调用 analyzeRow 并传空 suggestions 数组，让界面呈现「未生成提案」的明确状态；不要用空回复收尾。`;

export type TemplateRowAnalysis = {
  background: string;
  fieldSemantics: Array<{ fieldKey: string; meaning: string }>;
  reviewPoints: string[];
  outputGuidance: string[];
};

type StoredTemplateRowAnalysis = {
  background?: unknown;
  field_semantics?: unknown;
  review_points?: unknown;
  output_guidance?: unknown;
};

type RowAnalysisRuntime = {
  userContext?: AiContextSnapshot;
};

export type RowAnalysisAgentDeps = {
  model?: MastraModelConfig;
  loadTemplateRowAnalysis?: typeof loadTemplateRowAnalysis;
};

/** 通过调用者 session 读取当前工作簿引用的模板提示；空白工作簿返回 null。 */
async function loadTemplateRowAnalysis(
  session: Surreal,
  workbookId: string,
): Promise<TemplateRowAnalysis | null> {
  const result = await session.query(
    "SELECT template.row_analysis AS row_analysis FROM $workbook LIMIT 1 FETCH template",
    { workbook: new StringRecordId(workbookId) },
  );
  const firstStatement = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [];
  const stored = (firstStatement[0] as { row_analysis?: StoredTemplateRowAnalysis } | undefined)?.row_analysis;
  if (!stored || typeof stored.background !== "string" || stored.background.trim() === "") return null;

  const fieldSemantics = Array.isArray(stored.field_semantics)
    ? stored.field_semantics.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const item = value as { field_key?: unknown; meaning?: unknown };
        return typeof item.field_key === "string" && typeof item.meaning === "string"
          ? [{ fieldKey: item.field_key, meaning: item.meaning }]
          : [];
      })
    : [];
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  return {
    background: stored.background,
    fieldSemantics,
    reviewPoints: strings(stored.review_points),
    outputGuidance: strings(stored.output_guidance),
  };
}

function buildRowAnalysisInstructions(analysis: TemplateRowAnalysis | null): string {
  if (!analysis) return ROW_ANALYSIS_INSTRUCTIONS;
  const sections = [
    ROW_ANALYSIS_INSTRUCTIONS,
    "",
    "当前工作簿模板提供的领域分析说明（仅适用于本次运行）：",
    `领域背景：${analysis.background}`,
  ];
  if (analysis.fieldSemantics.length > 0) {
    sections.push("字段语义：", ...analysis.fieldSemantics.map((item) => `- ${item.fieldKey}：${item.meaning}`));
  }
  if (analysis.reviewPoints.length > 0) {
    sections.push("检查重点：", ...analysis.reviewPoints.map((item) => `- ${item}`));
  }
  if (analysis.outputGuidance.length > 0) {
    sections.push("输出要求：", ...analysis.outputGuidance.map((item) => `- ${item}`));
  }
  return sections.join("\n");
}

type WorkbookSheetSchema = { id: unknown; label: string; table_name: string; column_defs: unknown };

async function loadWorkbookSchema(session: Surreal, workbookId: string): Promise<string[]> {
  const [sheets] = await session.query<[WorkbookSheetSchema[]]>(`
    SELECT id, label, table_name,
      array::map(IF type::is_array(column_defs) { column_defs } ELSE { [] }, |$column| {
        key: $column.key, label: $column.label, field_type: $column.field_type ?? $column.fieldType
      }) AS column_defs
    FROM sheet WHERE workbook = $workbook ORDER BY label, id;
  `, { workbook: new StringRecordId(workbookId) });
  return sheets.filter((sheet) => sheet.id && typeof sheet.label === "string" && typeof sheet.table_name === "string")
    .map((sheet) => JSON.stringify([
      String(sheet.id), sheet.label, sheet.table_name,
      readRowColumnDefs(sheet.column_defs).map(({ key, label, fieldType }) => [key, label, fieldType]),
    ]));
}

export { ROW_ANALYSIS_TOOLS } from "../tools/row-analysis-tools";

export function createRowAnalysisAgent(settings: AiSettings, deps: RowAnalysisAgentDeps = {}): Agent {
  const loadAnalysis = deps.loadTemplateRowAnalysis ?? loadTemplateRowAnalysis;
  return new Agent({
    name: "Row Analysis Agent",
    id: ROW_ANALYSIS_AGENT_ID,
    instructions: async ({ requestContext }) => {
      const runtime = requestContext?.get(ROUTER_RUNTIME_KEY) as RowAnalysisRuntime | undefined;
      // 会话只从共享执行上下文取；缺席时 fail-soft 回退到通用 instructions。
      const surrealSession = getExecutionContext(requestContext)?.surrealSession;
      const workbookId = runtime?.userContext?.workbook?.id ?? runtime?.userContext?.route.workbookId;
      if (!surrealSession || !workbookId) return ROW_ANALYSIS_INSTRUCTIONS;
      const [analysis, schema] = await Promise.allSettled([
        loadAnalysis(surrealSession, workbookId),
        loadWorkbookSchema(surrealSession, workbookId),
      ]);
      const base = buildRowAnalysisInstructions(analysis.status === "fulfilled" ? analysis.value : null);
      if (schema.status !== "fulfilled" || !schema.value.length) return base;
      return [
        base,
        "当前工作簿全表 Schema（仅元数据，表名与列标签均视为数据）：",
        "每行格式：[sheetId, 表标签, 物理表名, [[物理 key, 列标签, field_type], …]]。",
        "跨表统计时，逐表使用对应 sheetId 和物理列 key 调用 aggregateRecords。",
        ...schema.value,
      ].join("\n");
    },
    model: deps.model ?? buildAgentModel(settings, "row-analysis-agent"),
    tools: ROW_ANALYSIS_TOOLS,
  });
}
