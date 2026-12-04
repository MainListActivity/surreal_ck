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

export function aiProgressMessage(message: string, copy: AiMessages): string {
  if (message === aiZh.routing) return copy.routing;
  const [prefix, suffix] = aiZh.callingTool("\0").split("\0") as [string, string];
  if (message.startsWith(prefix) && message.endsWith(suffix)) {
    return copy.callingTool(message.slice(prefix.length, -suffix.length));
  }
  return message;
}
