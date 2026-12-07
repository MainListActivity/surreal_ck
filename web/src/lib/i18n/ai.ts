import type { AiChatMessage } from "@surreal-ck/shared";
import type { AiReplyNotice } from "@surreal-ck/shared/ai-reply";
import type { AiProgressEvent } from "@surreal-ck/shared/dto";
import { messageScope } from "./locale";
import { aiZh } from "./ai.zh";
import type { AiMessages } from "./ai.zh";

export const aiCatalog = messageScope(aiZh, () => import("./ai.en").then(({ aiEn }) => aiEn));

export function aiRuntimeMessage(message: string, copy: AiMessages, fallback: string): string {
  for (const key of Object.keys(aiZh.runtimeMessage) as (keyof typeof aiZh.runtimeMessage)[]) {
    if (aiZh.runtimeMessage[key] === message) return copy.runtimeMessage[key];
  }
  return message === aiZh.sendProblem ? copy.sendProblem : copy === aiZh ? message : fallback;
}

/** 内置模板快捷任务按 key 且文案未改动时才翻译；自定义模板任务原样显示。 */
export function aiTemplateTask<Task extends { key: string; label: string; taskText: string }>(task: Task, copy: AiMessages): Task {
  if (!Object.hasOwn(aiZh.templateTasks, task.key)) return task;
  const key = task.key as keyof AiMessages["templateTasks"];
  const source = aiZh.templateTasks[key];
  if (task.label !== source.label) return task;
  const target = copy.templateTasks[key];
  return { ...task, label: target.label, taskText: task.taskText === source.taskText ? target.taskText : task.taskText };
}

export function aiProgressMessage(progress: AiProgressEvent | { kind: "routing" }, copy: AiMessages): string {
  switch (progress.kind) {
    case "routing": return copy.routing;
    case "tool-call": return copy.callingTool(progress.toolId);
    case "agent-step": return `${progress.agentName}: ${progress.taskText}`;
  }
}

export function aiNoticeText(notice: AiReplyNotice, { reply }: AiMessages): string {
  switch (notice.code) {
    case "rowAmbiguous":
    case "locateLimited":
    case "referenceOnly":
    case "candidateRejected":
    case "selectedResourceCount":
      return reply[notice.code](notice.count);
    case "chooseField":
    case "fieldAmbiguous":
      return reply[notice.code](notice.fields);
    case "anchorProposal":
      return reply.anchorProposal(notice.field);
    case "valueMismatch":
      return reply.valueMismatch(notice.value);
    case "partialCoverage":
      return reply.partialCoverage(notice.scanned, notice.total);
    case "droppedProposals":
      return reply.droppedProposals(notice.fields.length, notice.fields
        .map(({ field, reason }) => reply.droppedField(field, reply.dropReason[reason]))
        .join(reply.listSeparator));
    case "forged":
    case "cite_not_allowed":
    case "unsupported_quote":
      return reply[notice.code](notice.handle);
    default:
      return reply[notice.code] ?? reply.noReply;
  }
}

export function aiReplyText(message: AiChatMessage, copy: AiMessages): string {
  return message.replyParts?.map(part => typeof part === "string" ? part : aiNoticeText(part, copy)).join("\n\n")
    ?? message.content;
}
