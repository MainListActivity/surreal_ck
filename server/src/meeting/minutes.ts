/**
 * AI 会议纪要：把会议信息、案件背景、主持人补充的议程和完整的逐条发言（带编号、时间、发言人）交给 Gemini，
 * 按固定 JSON 结构产出纪要，每条要点都引用所依据的发言编号，便于人工核对。
 *
 * 提示词刻意交代清楚误判来源：语音转写的同音错字、按音轨归属发言人的局限、提议与决定的区别、
 * 关键数字不得推算，以及背景资料只用于理解、不能当作会上讨论内容。
 */
import { z } from "zod";
import type { AccessTokenSource } from "./transcribe-providers";

export type MinutesParticipant = { id: string; name: string; role: string };
export type MinutesUtterance = { speakerId: string; speakerName: string; text: string; at: Date };
export type MinutesCase = {
  caseName: string; caseNumber?: string; courtName?: string; debtorName?: string; administratorName?: string;
  procedureType?: string; acceptanceDate?: string; filingDeadline?: string; bankruptcyDeclaredAt?: string;
};
export type MinutesInput = {
  title: string;
  kind: "private" | "roster";
  context?: string;
  startedAt: Date;
  endedAt?: Date;
  participants: MinutesParticipant[];
  utterances: MinutesUtterance[];
  caseInfo?: MinutesCase;
};

const ref = z.array(z.number().int()).default([]);
export const meetingMinutesSchema = z.object({
  summary: z.string().min(1),
  topics: z.array(z.object({ title: z.string().min(1), points: z.array(z.string().min(1)).default([]), refs: ref })).default([]),
  decisions: z.array(z.object({ content: z.string().min(1), status: z.enum(["已决定", "待确认"]), refs: ref })).default([]),
  actionItems: z.array(z.object({
    task: z.string().min(1), owner: z.string().nullable().default(null), due: z.string().nullable().default(null), refs: ref,
  })).default([]),
  openQuestions: z.array(z.object({ content: z.string().min(1), refs: ref })).default([]),
  caveats: z.array(z.string().min(1)).default([]),
});
export type MeetingMinutes = z.infer<typeof meetingMinutesSchema>;

/** 发言记录上限（字符）；约等于十余小时会议，超出说明数据异常。 */
export const MAX_TRANSCRIPT_CHARS = 400_000;

const ROLE_LABELS: Record<string, string> = { host: "主持人", cohost: "协办人", speaker: "发言人", listener: "旁听" };
const PROCEDURE_LABELS: Record<string, string> = {
  liquidation: "破产清算", reorganization: "破产重整", conciliation: "破产和解", pre_reorganization: "预重整",
};

const SYSTEM_INSTRUCTION = `你是律师事务所与破产管理人团队的会议纪要秘书，根据会议的语音转写记录整理正式会议纪要，供存档和后续执行使用。

必须遵守：
1. 只依据「发言记录」整理纪要。「会议信息」「案件背景」「主持人补充的背景与议程」只用于理解语境、人名和术语，不得当作会上讨论过的内容写入纪要；议程里有但会上没谈到的事项，不要写成已讨论。
2. 发言记录来自语音自动转写，可能有同音错字、断句错误、漏字或重复。请结合上下文、案件背景和下方术语表理解原意；明显的转写错误可在纪要中改用正确用语，但对人名、公司名、金额、日期、案号、比例等关键信息，只有在上下文能确定时才更正，无法确定的保留原文并在 caveats 中写明。
3. 发言人按参会设备的麦克风音轨识别：同一台设备旁可能坐着多人，主持人的麦克风也可能收进旁人的声音，因此标注的发言人不一定准确。若内容与标注发言人明显不符，不要强行归属，用「有参会人提出」等中性表述，并在 caveats 中说明。
4. 决定事项：只有会上明确表态同意、确定或拍板的，status 才写「已决定」；仅提出建议、讨论倾向、个人意见或尚待他人确认的，写「待确认」。不得把个别人的观点写成集体决定。
5. 待办事项：只有会上明确由谁负责的才填写 owner（用会上的称呼），否则为 null；due 只采用会上明确提到的期限，原话是相对时间（如「下周三」「月底前」）时，按会议日期换算为具体日期并在括号中保留原话，未提期限为 null。不要自行补充会上没有提到的任务。
6. 金额、数量、日期、比例、案号等数字必须与原话一致，不得四舍五入、合计或推算。
7. 每条要点、决定、待办和问题都要在 refs 中列出所依据的发言编号（方括号中 # 后的数字），只引用真实存在的编号。
8. 发言记录很短或没有实质内容时，如实说明，不要扩写或编造。
9. 使用简体中文，措辞正式、简洁、客观，不加评价。summary 用三到六句话概括会议目的、主要讨论和结论。
10. caveats 记录转写质量、发言人归属、信息缺失等需要人工核对的地方；没有则为空数组。

常用术语（供识别转写错误）：管理人、债权人会议、债权人委员会、债权申报、债权审查、债权确认、债权表、无异议债权、异议债权、债权确认之诉、有财产担保债权、别除权、取回权、抵销权、职工债权、税款债权、普通债权、劣后债权、共益债务、破产费用、破产财产、财产变价方案、财产分配方案、提存、重整计划（草案）、和解协议、表决、表决组、出资人组、清偿率、受理裁定、宣告破产、终结破产程序、管理人报告、审计报告、评估报告、受理法院、合议庭、债务人、投资人、招募。`;

function time(date: Date): string {
  return date.toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
}

/** 北京时间「2026年12月2日 星期三 10:00」；自行拼接，避免不同 ICU 版本的格式差异。 */
function dateTime(date: Date): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric", weekday: "long",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}年${parts.month}月${parts.day}日 ${parts.weekday} ${parts.hour}:${parts.minute}`;
}

function minutesBetween(start: Date, end: Date): number {
  return Math.max(1, Math.round((end.getTime() - start.getTime()) / 60_000));
}

function caseSection(info: MinutesCase): string {
  const rows: [string, string | undefined][] = [
    ["案件名称", info.caseName], ["案号", info.caseNumber], ["受理法院", info.courtName], ["债务人", info.debtorName],
    ["管理人", info.administratorName], ["程序类型", info.procedureType ? PROCEDURE_LABELS[info.procedureType] ?? info.procedureType : undefined],
    ["受理日期", info.acceptanceDate], ["债权申报截止日", info.filingDeadline], ["宣告破产日期", info.bankruptcyDeclaredAt],
  ];
  return rows.flatMap(([label, value]) => value?.trim() ? [`- ${label}：${value.trim()}`] : []).join("\n");
}

/** 组装提示词；发言按给定顺序（调用方已按时间、序号排序）从 1 编号，纪要中的 refs 即引用这些编号，页面按同样顺序展示。 */
export function buildMinutesPrompt(input: MinutesInput): string {
  const utterances = input.utterances;
  const last = utterances.at(-1)?.at;
  const end = input.endedAt ?? last ?? input.startedAt;
  const roleOf = new Map(input.participants.map((person) => [person.id, ROLE_LABELS[person.role] ?? person.role]));
  const speakers = new Map<string, { name: string; count: number }>();
  for (const item of utterances) {
    const entry = speakers.get(item.speakerId) ?? { name: item.speakerName, count: 0 };
    entry.count += 1;
    speakers.set(item.speakerId, entry);
  }
  const people = new Map<string, string>();
  for (const person of input.participants) people.set(person.id, `- ${person.name}（${ROLE_LABELS[person.role] ?? person.role}）`);
  for (const [id, { name }] of speakers) if (!people.has(id)) people.set(id, `- ${name}`);
  const counted = [...people].map(([id, line]) => {
    const count = speakers.get(id)?.count ?? 0;
    return `${line}：发言 ${count} 条`;
  });

  const sections = [
    "## 会议信息",
    `- 会议名称：${input.title}`,
    `- 会议类型：${input.kind === "roster" ? "债权人会议（名册会议，参会者为核验身份后的债权人等）" : "团队内部会议（工作区成员）"}`,
    `- 会议时间：${dateTime(input.startedAt)} 开始，约 ${minutesBetween(input.startedAt, end)} 分钟（北京时间）`,
    "- 参会人（括号内为会议角色）：",
    ...counted,
  ];
  if (input.caseInfo) {
    const info = caseSection(input.caseInfo);
    if (info) sections.push("", "## 案件背景（工作区登记信息，仅供理解语境）", info);
  }
  if (input.context?.trim()) sections.push("", "## 主持人补充的背景与议程（仅供理解语境）", input.context.trim());
  sections.push(
    "",
    `## 发言记录（共 ${utterances.length} 条，语音自动转写，可能有错字）`,
    ...utterances.map((item, index) => {
      const role = roleOf.get(item.speakerId);
      return `[#${index + 1} ${time(item.at)}] ${item.speakerName}${role ? `（${role}）` : ""}：${item.text}`;
    }),
  );
  return sections.join("\n");
}

/** Vertex responseSchema（OpenAPI 子集），与 meetingMinutesSchema 对应。 */
const refsSchema = { type: "ARRAY", items: { type: "INTEGER" }, description: "所依据的发言编号" };
export const VERTEX_MINUTES_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING", description: "三到六句话的会议概述" },
    topics: {
      type: "ARRAY",
      description: "按讨论顺序列出的议题",
      items: {
        type: "OBJECT",
        properties: { title: { type: "STRING" }, points: { type: "ARRAY", items: { type: "STRING" } }, refs: refsSchema },
        required: ["title", "points", "refs"],
      },
    },
    decisions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { content: { type: "STRING" }, status: { type: "STRING", enum: ["已决定", "待确认"] }, refs: refsSchema },
        required: ["content", "status", "refs"],
      },
    },
    actionItems: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          task: { type: "STRING" }, owner: { type: "STRING", nullable: true }, due: { type: "STRING", nullable: true }, refs: refsSchema,
        },
        required: ["task", "owner", "due", "refs"],
      },
    },
    openQuestions: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { content: { type: "STRING" }, refs: refsSchema }, required: ["content", "refs"] },
    },
    caveats: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["summary", "topics", "decisions", "actionItems", "openQuestions", "caveats"],
} as const;

/** 解析模型输出并去掉越界的发言编号。 */
export function parseMinutes(raw: string, utteranceCount: number): MeetingMinutes {
  const text = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gu, "");
  const minutes = meetingMinutesSchema.parse(JSON.parse(text));
  const clean = (refs: number[]) => [...new Set(refs.filter((value) => value >= 1 && value <= utteranceCount))].sort((a, b) => a - b);
  return {
    ...minutes,
    topics: minutes.topics.map((item) => ({ ...item, refs: clean(item.refs) })),
    decisions: minutes.decisions.map((item) => ({ ...item, refs: clean(item.refs) })),
    actionItems: minutes.actionItems.map((item) => ({ ...item, refs: clean(item.refs) })),
    openQuestions: minutes.openQuestions.map((item) => ({ ...item, refs: clean(item.refs) })),
  };
}

export type MinutesModelConfig = { project: string; location: string; model: string; token: AccessTokenSource };
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class MinutesError extends Error {}

function vertexBase(location: string): string {
  return location === "global" ? "https://aiplatform.googleapis.com" : `https://${location}-aiplatform.googleapis.com`;
}

/** 调 Vertex generateContent 生成纪要。 */
export async function generateMinutes(input: MinutesInput, config: MinutesModelConfig, fetcher: Fetch = fetch): Promise<MeetingMinutes> {
  if (!input.utterances.length) throw new MinutesError("还没有发言记录");
  const prompt = buildMinutesPrompt(input);
  if (prompt.length > MAX_TRANSCRIPT_CHARS) throw new MinutesError("发言记录过长，无法生成纪要");
  const url = `${vertexBase(config.location)}/v1/projects/${config.project}/locations/${config.location}/publishers/google/models/${config.model}:generateContent`;
  const response = await fetcher(url, {
    method: "POST",
    headers: { authorization: `Bearer ${await config.token()}`, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 32_768,
        responseMimeType: "application/json",
        responseSchema: VERTEX_MINUTES_SCHEMA,
      },
    }),
    signal: AbortSignal.timeout(300_000),
  });
  const body = await response.json().catch(() => undefined) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
    error?: { message?: string };
  } | undefined;
  if (!response.ok) throw new MinutesError(`模型调用失败（${response.status}）${body?.error?.message ? `：${body.error.message.slice(0, 200)}` : ""}`);
  const candidate = body?.candidates?.[0];
  const text = (candidate?.content?.parts ?? []).filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
  if (!text) throw new MinutesError(`模型没有返回纪要${candidate?.finishReason ? `（${candidate.finishReason}）` : ""}`);
  try {
    return parseMinutes(text, input.utterances.length);
  } catch {
    throw new MinutesError(`模型返回的纪要格式无法解析${candidate?.finishReason && candidate.finishReason !== "STOP" ? `（${candidate.finishReason}）` : ""}`);
  }
}
