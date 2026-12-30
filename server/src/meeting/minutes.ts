import {
  MINUTES_CHECKS, MINUTES_DECISIONS, MINUTES_RESPONSES, type MinutesFailureCode,
} from "@surreal-ck/shared/meeting-presentation";
/**
 * AI 会议纪要：把会议信息、案件背景、主持人补充的议程和完整的逐条发言（带编号、时间、发言人）交给 Gemini，
 * 按固定 JSON 结构产出纪要，每条要点都引用所依据的发言编号，便于人工核对。
 *
 * 提示词刻意交代清楚误判来源：语音转写的同音错字、按音轨归属发言人的局限、提议与决定的区别、
 * 关键数字不得推算，以及背景资料只用于理解、不能当作会上讨论内容。
 */
import { z } from "zod";
import type { AccessTokenSource } from "./transcribe-providers";

/** 登录凭证没有姓名时会议使用的占位名；纪要不能把它当成人名。 */
export const UNNAMED_PARTICIPANT = "未设置姓名";
const PLACEHOLDER_NAMES = new Set([UNNAMED_PARTICIPANT, "参会人"]);

export type MinutesParticipant = { id: string; name: string; role: string };
export type MinutesUtterance = { speakerId: string; speakerName: string; text: string; at: Date };
export type MinutesCase = {
  timeZone?: string;
  caseName: string; caseNumber?: string; courtName?: string; debtorName?: string; administratorName?: string;
  procedureType?: string; acceptanceDate?: string; filingDeadline?: string; bankruptcyDeclaredAt?: string;
};
export type MinutesInput = {
  timeZone?: string;
  uiLocale?: "zh" | "en";
  title: string;
  kind: "private" | "roster";
  context?: string;
  startedAt: Date;
  endedAt?: Date;
  participants: MinutesParticipant[];
  utterances: MinutesUtterance[];
  caseInfo?: MinutesCase;
  /** 工作区登记的债权人名称及联系人，用于纠正转写中的同音错字。 */
  names?: string[];
};

const ref = z.array(z.number().int()).default([]);
export const meetingMinutesSchema = z.object({
  summary: z.string().min(1),
  topics: z.array(z.object({ title: z.string().min(1), points: z.array(z.string().min(1)).default([]), refs: ref })).default([]),
  decisions: z.array(z.object({
    content: z.string().min(1), status: z.enum(MINUTES_DECISIONS), decidedBy: z.string().nullable().default(null), refs: ref,
  })).default([]),
  actionItems: z.array(z.object({
    task: z.string().min(1), owner: z.string().nullable().default(null), due: z.string().nullable().default(null),
    dueSaid: z.string().nullable().default(null), refs: ref,
  })).default([]),
  openQuestions: z.array(z.object({ content: z.string().min(1), refs: ref })).default([]),
  requests: z.array(z.object({
    party: z.string().min(1), content: z.string().min(1), status: z.enum(MINUTES_RESPONSES),
    response: z.string().nullable().default(null), refs: ref,
  })).default([]),
  checks: z.array(z.object({ kind: z.enum(MINUTES_CHECKS), content: z.string().min(1), refs: ref })).default([]),
  caveats: z.array(z.string().min(1)).default([]),
});
export type MeetingMinutes = z.infer<typeof meetingMinutesSchema>;

/** 发言记录上限（字符）；约等于十余小时会议，超出说明数据异常。 */
export const MAX_TRANSCRIPT_CHARS = 400_000;

/** 名单词表上限，避免超大名册挤占提示词。 */
export const MAX_NAMES = 2000;

const ROLE_LABELS: Record<string, string> = { host: "主持人", cohost: "协办人", speaker: "发言人", listener: "旁听" };
const PROCEDURE_LABELS: Record<string, string> = {
  liquidation: "破产清算", reorganization: "破产重整", conciliation: "破产和解", pre_reorganization: "预重整",
};

const SYSTEM_INSTRUCTION = `你是律师事务所与破产管理人团队的会议纪要秘书，根据会议的语音转写记录整理正式会议纪要，供存档和后续执行使用。

必须遵守：
1. 只依据「发言记录」整理纪要。「会议信息」「案件背景」「案件名单」「主持人补充的背景与议程」只用于理解语境、人名和术语，不得当作会上讨论过的内容写入纪要；议程里有但会上没谈到的事项，不要写成已讨论。议题标题用会上实际说的事项命名，不要套用议程措辞；互不相关的事项分成不同议题。
2. 发言记录来自语音自动转写，常有同音、近音错字，机构简称尤其容易被听成读音相近的另一家机构。机构名、人名与「案件名单」或背景里的名称读音相近而字不同时，按名单或背景更正，并在 checks 中写一条 kind=name：「转写为某某，已按名单更正为某某」。名单和背景里都没有的机构名、人名，保留原文，同样在 checks 中列一条 kind=name，提示对照录音核实写法。术语、称谓的错字（如把「管理人」听成「管理员」）可以更正，但在 checks 中写一条 kind=wording，写明转写原文和更正结果；更正可能丢字或改变语气的（如「只确认了」被听成「之确认了」），要指出来。
3. 金额、数量、比例、案号必须与原话一致，不得四舍五入、合计、推算、换算单位或补上原话没有的单位、币种；原话用「万元」「亿元」等单位说的金额照原单位写（如「128万元」不得改成「1,280,000元」）；只有原话本身就以「元」为单位、且是七位数以上的阿拉伯数字时，正文才加千分位（如 12865000元 写作 12,865,000元），只改写法不改数值；会上出现的每一个金额、案号、比例都在 checks 中列一条 kind=amount，写「转写为……」（发言记录是语音转写，不是经核实的原话），提示对照录音和申报材料核实；同一金额前后写法不一致的，合并为一条并指出。
4. 发言人按参会设备的麦克风音轨识别：同一台设备旁可能坐着多人，因此标注的发言人不一定是实际说话人。「会议信息」写明了本场有几个音轨；只有一个音轨而发言内容涉及多人时，在 checks 中写一条 kind=speaker，说明全部发言来自同一设备、无法区分实际说话人。判断某人是否参会时，参会人列表和主持人补充的背景只要任一处出现就算列明，不要误报「未列出」。内容与标注发言人明显不符时用「有参会人提出」等中性表述。标为「未设置姓名」的发言人没有登记真实姓名，不要把它当作人名写进纪要，用「主持人」或「有参会人」指代，并在 checks 中写一条 kind=speaker 提示补全姓名。债权人会议中发言人显示的是名册登记的单位名称；发言中自报代理人身份的（如「我是某公司的代理人张律师」），纪要中写成「某公司（代理人张律师）」，并在 checks 中写一条 kind=speaker，提示与名册登记的代理人核对。
5. decisions 只收录会议作出的决定：有人提出并得到明确表态同意，或主持人以会议名义宣布确定的事项。只有一人发言、没有他人表态同意的指示，不是决定，除非主持人明确以会议名义宣布「决定」「定下来」。主持人给具体人员布置工作（谁在何时前做什么、按什么口径做）只写入 actionItems，不要再写成决定；转述法律规定、既有事实或工作要求的，也不是决定。确实是决定的写 status=decided，decidedBy 写宣布人或表态同意的人；提出了但没有明确定下来的写 status=pending。不得把个别人的观点写成集体决定。参会人（如债权人及其代理人）提出的请求、主张或异议，一律写入 requests，不写入 decisions。
6. 待办事项：只有会上明确由谁负责的才填写 owner（用会上的称呼），否则为 null。dueSaid 原样抄写会上说的期限原话（如「下周三之前」「月底前」「12月15日」），未提期限为 null。due 写按会议日期（时区见「会议信息」）换算出的具体日期，格式 YYYY-MM-DD；原话已是具体日期的直接转写；「N日内」按自然日、从会议次日起算；「N个工作日内」从会议次日起按周一至周五顺延计算，并在 checks 中写一条 kind=date，提示未扣除法定节假日和调休、需确认；同一份纪要里的相对期限都要按这个口径换算，不能有的换算有的不换算；无法确定的为 null。原话是「之前」「前」「内」而没有说明是否含当天的，在 checks 中写一条 kind=date，提示确认截止日是否含当日。主持人或管理人在会上答应要做的事（如「管理人会对差额进行复核」）也是待办，owner 写管理人（或会上的称呼），没说期限的 dueSaid、due 为 null。不要自行补充会上没有提到的任务。
7. requests 记录参会各方提出的请求、主张、异议，一项诉求一条：同一方一次提出多项请求的，每项单独列一条、各自判定回应状态，不要合并；party 写提出方（如「某某有限公司（代理人李律师）」），content 写诉求内容；回应必须针对这项诉求本身：主持人或管理人对诉求的每一部分都作了答复的，status=answered；只答复了其中一部分的，status=partial，并在 response 里写明答复了什么、哪部分没有答复；只就相关事项另作安排（如要求对方补交材料）而没有答复诉求本身的，不算回应，status=unanswered，response 可写明会上的相关安排。待办事项里区分「承诺」与「要求」：发言人自己承诺要做的事写明是其承诺，主持人要求某方做的写明是主持人要求，不要把一方自己的承诺说成主持人布置的。
8. 不得添加原话没有的程度、评价或修饰，例如会上只说「下次再议」，就写「留待下次会议讨论」，不要写「未作深入讨论」「经充分讨论」。summary 中只说会上实际发生的事，没有讨论过程的不要写「讨论了」，可写「会议布置了」「会议提出」。
9. 每条要点、决定、待办、诉求、问题和核对项都要在 refs 中列出所依据的发言编号（方括号中 # 后的数字），只引用真实存在、且直接包含该内容的发言；不要因为话题相关就顺带引用别的发言，例如某方自己承诺的事项，不引用主持人对另一方的安排。
10. 发言记录很短或没有实质内容时，如实说明，不要扩写或编造。
11. 措辞正式、简洁、客观，不加评价。summary 用三到六句话概括会议目的、主要事项和结论；写到主持人或管理人的回应时要与 requests 的判定一致，具体写明答复了哪一方的什么、哪些诉求没有作答，不要笼统写「对各方发言进行了回应」。
12. checks 是给人工核对的清单，按上面第 2、3、4、6 条逐项列出；每条都写明涉及哪一方的什么事项（如「某某公司申报的货款债权金额转写为……」），不要只写「转写为……」让人去翻编号；条目中的日期按回答语言写明年月日；内容完全相同的多条发言（可能是重复转写或设备异常）也列一条 kind=other；caveats 只写不属于这些类别的整体性提示（如转写质量很差、录音中断），没有则为空数组。

常用术语（供识别转写错误）：管理人、债权人会议、债权人委员会、债权申报、债权审查、债权确认、债权表、无异议债权、异议债权、债权确认之诉、有财产担保债权、别除权、取回权、抵销权、职工债权、税款债权、普通债权、劣后债权、共益债务、破产费用、破产财产、财产变价方案、财产分配方案、提存、重整计划（草案）、和解协议、表决、表决组、出资人组、清偿率、受理裁定、宣告破产、终结破产程序、管理人报告、审计报告、评估报告、受理法院、合议庭、债务人、投资人、招募。`;

function time(date: Date, timeZone = "Asia/Shanghai"): string {
  return date.toLocaleTimeString("zh-CN", { hour12: false, timeZone });
}

/** 案件或会议基准时区「2026年12月2日 星期三 10:00」；自行拼接，避免不同 ICU 版本的格式差异。 */
function dateTime(date: Date, timeZone = "Asia/Shanghai"): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("zh-CN", {
    timeZone, year: "numeric", month: "numeric", day: "numeric", weekday: "long",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}年${parts.month}月${parts.day}日 ${parts.weekday} ${parts.hour}:${parts.minute}`;
}

/** 先取会议当地日历日，再按自然日运算，避免夏令时及模型换算偏差。 */
export function calendarMinutes(minutes: MeetingMinutes, input: MinutesInput) {
  const deadlineTimeZone = input.timeZone ?? "Asia/Shanghai";
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: deadlineTimeZone }).format(input.startedAt);
  const actionItems = minutes.actionItems.map(item => {
    const phrase = item.dueSaid?.trim() ?? "";
    const count = /^(?:会后)?([1-9]\d{0,3})\s*[天日]内$/u.exec(phrase)
      ?? /^within\s+([1-9]\d{0,3})\s+days?$/iu.exec(phrase);
    const week = /^下周([一二三四五六日天])(?:之前|前)?$/u.exec(phrase);
    const next = /^next (Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/iu.exec(phrase);
    if (!count && !week && !next) return item;
    const date = new Date(day + "T00:00:00Z");
    const target = week ? "一二三四五六日".indexOf(week[1]!.replace("天", "日"))
      : ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].indexOf(next?.[1]?.slice(0, 3).toLowerCase() ?? "");
    date.setUTCDate(date.getUTCDate() + (count ? Number(count[1]) : 7 - (date.getUTCDay() + 6) % 7 + target));
    return { ...item, due: date.toISOString().slice(0, 10) };
  });
  return { ...minutes, deadlineTimeZone, actionItems };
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

function shown(name: string): string {
  return PLACEHOLDER_NAMES.has(name.trim()) ? UNNAMED_PARTICIPANT : name;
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
  for (const person of input.participants) people.set(person.id, `- ${shown(person.name)}（${ROLE_LABELS[person.role] ?? person.role}）`);
  for (const [id, { name }] of speakers) if (!people.has(id)) people.set(id, `- ${shown(name)}`);
  const counted = [...people].map(([id, line]) => {
    const count = speakers.get(id)?.count ?? 0;
    return `${line}：发言 ${count} 条`;
  });

  const sections = [
    "## 会议信息",
    `- 会议名称：${input.title}`,
    `- 会议类型：${input.kind === "roster" ? "债权人会议（名册会议，参会者为核验身份后的债权人等）" : "团队内部会议（工作区成员）"}`,
    `- 会议时间：${dateTime(input.startedAt, input.timeZone)} 开始，约 ${minutesBetween(input.startedAt, end)} 分钟（${input.timeZone ?? "北京时间"}）`,
    `- 发言音轨：${speakers.size} 个（每个参会设备一个音轨）`,
    "- 参会人（括号内为会议角色）：",
    ...counted,
  ];
  if (input.caseInfo) {
    const info = caseSection(input.caseInfo);
    if (info) sections.push("", "## 案件背景（工作区登记信息，仅供理解语境）", info);
  }
  const names = [...new Set((input.names ?? []).map((name) => name.trim()).filter(Boolean))].slice(0, MAX_NAMES);
  if (names.length) sections.push("", "## 案件名单（工作区登记的债权人及联系人，仅用于核对名称写法）", names.join("、"));
  if (input.context?.trim()) sections.push("", "## 主持人补充的背景与议程（仅供理解语境）", input.context.trim());
  sections.push(
    "",
    `## 发言记录（共 ${utterances.length} 条，语音自动转写，可能有错字）`,
    ...utterances.map((item, index) => {
      const role = roleOf.get(item.speakerId);
      return `[#${index + 1} ${time(item.at, input.timeZone)}] ${shown(item.speakerName)}${role ? `（${role}）` : ""}：${item.text}`;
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
        properties: {
          content: { type: "STRING" }, status: { type: "STRING", enum: [...MINUTES_DECISIONS] },
          decidedBy: { type: "STRING", nullable: true, description: "谁宣布或谁表态同意" }, refs: refsSchema,
        },
        required: ["content", "status", "decidedBy", "refs"],
      },
    },
    actionItems: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          task: { type: "STRING" }, owner: { type: "STRING", nullable: true },
          due: { type: "STRING", nullable: true, description: "按会议日期换算的具体日期 YYYY-MM-DD" },
          dueSaid: { type: "STRING", nullable: true, description: "会上说的期限原话" }, refs: refsSchema,
        },
        required: ["task", "owner", "due", "dueSaid", "refs"],
      },
    },
    openQuestions: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { content: { type: "STRING" }, refs: refsSchema }, required: ["content", "refs"] },
    },
    requests: {
      type: "ARRAY",
      description: "参会各方提出的请求、主张、异议及是否得到回应",
      items: {
        type: "OBJECT",
        properties: {
          party: { type: "STRING" }, content: { type: "STRING" }, status: { type: "STRING", enum: [...MINUTES_RESPONSES] },
          response: { type: "STRING", nullable: true }, refs: refsSchema,
        },
        required: ["party", "content", "status", "response", "refs"],
      },
    },
    checks: {
      type: "ARRAY",
      description: "需人工核对的名称、用语、金额、日期、发言人等",
      items: {
        type: "OBJECT",
        properties: { kind: { type: "STRING", enum: [...MINUTES_CHECKS] }, content: { type: "STRING" }, refs: refsSchema },
        required: ["kind", "content", "refs"],
      },
    },
    caveats: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["summary", "topics", "decisions", "actionItems", "openQuestions", "requests", "checks", "caveats"],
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
    requests: minutes.requests.map((item) => ({ ...item, refs: clean(item.refs) })),
    checks: minutes.checks.map((item) => ({ ...item, refs: clean(item.refs) })),
  };
}

export type MinutesModelConfig = { project: string; location: string; model: string; token: AccessTokenSource };
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class MinutesError extends Error {
  constructor(readonly code: MinutesFailureCode, message: string) { super(message); }
}

function vertexBase(location: string): string {
  return location === "global" ? "https://aiplatform.googleapis.com" : `https://${location}-aiplatform.googleapis.com`;
}

/** 调 Vertex generateContent 生成纪要。 */
export async function generateMinutes(input: MinutesInput, config: MinutesModelConfig, fetcher: Fetch = fetch): Promise<MeetingMinutes> {
  if (!input.utterances.length) throw new MinutesError("empty", "还没有发言记录");
  const prompt = buildMinutesPrompt(input);
  if (prompt.length > MAX_TRANSCRIPT_CHARS) throw new MinutesError("tooLong", "发言记录过长，无法生成纪要");
  const url = `${vertexBase(config.location)}/v1/projects/${config.project}/locations/${config.location}/publishers/google/models/${config.model}:generateContent`;
  const language = input.uiLocale === "en" ? "English" : "Simplified Chinese";
  const languageInstruction = `Write your summary and analysis in ${language}. Preserve names, direct quotations, citations, dueSaid, and the exact amounts and units as stated. Always use the schema's status and kind codes.`;
  const response = await fetcher(url, {
    method: "POST",
    headers: { authorization: `Bearer ${await config.token()}`, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION + "\n\n" + languageInstruction }] },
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
  if (!response.ok) throw new MinutesError("modelUnavailable", `模型调用失败（${response.status}）${body?.error?.message ? `：${body.error.message.slice(0, 200)}` : ""}`);
  const candidate = body?.candidates?.[0];
  const text = (candidate?.content?.parts ?? []).filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
  if (!text) throw new MinutesError("modelEmpty", `模型没有返回纪要${candidate?.finishReason ? `（${candidate.finishReason}）` : ""}`);
  try {
    return parseMinutes(text, input.utterances.length);
  } catch {
    throw new MinutesError("modelInvalid", `模型返回的纪要格式无法解析${candidate?.finishReason && candidate.finishReason !== "STOP" ? `（${candidate.finishReason}）` : ""}`);
  }
}
