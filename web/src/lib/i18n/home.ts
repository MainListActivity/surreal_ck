import { messageScope, type Locale } from "./locale";
import { homeZh, type HomeMessages } from "./home.zh";

export const homeCatalog = messageScope(
  homeZh,
  () => import("./home.en").then(({ homeEn }) => homeEn),
);

export type HomeIssue = { key: keyof HomeMessages["errors"]; detail?: string };

export function homeIssueText({ key, detail }: HomeIssue, language: Locale, messages: HomeMessages): string {
  return language === "zh" ? detail ?? messages.errors[key] : messages.errors[key];
}
