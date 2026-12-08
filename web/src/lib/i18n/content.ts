import { contentZh, type ContentMessages } from "./content.zh";
import { messageScope } from "./locale";

export const contentCatalog = messageScope(contentZh, () => import("./content.en").then(({ contentEn }) => contentEn));

export function contentMatchReason(reason: string, messages: ContentMessages["entry"]): string {
  const keys = Object.keys(contentZh.entry.matchReasons) as Array<keyof typeof contentZh.entry.matchReasons>;
  const key = keys.find(value => contentZh.entry.matchReasons[value] === reason);
  return key ? messages.matchReasons[key] : reason;
}
