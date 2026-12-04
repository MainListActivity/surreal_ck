import { messageScope, type Locale } from "./locale";
import { settingsZh, type SettingsMessages } from "./settings.zh";

export const settingsCatalog = messageScope(
  settingsZh,
  () => import("./settings.en").then(({ settingsEn }) => settingsEn),
);

export type SettingsIssue = { key: keyof SettingsMessages["errors"]; detail?: string };

export function settingsIssueText({ key, detail }: SettingsIssue, language: Locale, messages: SettingsMessages): string {
  return language === "zh" ? detail ?? messages.errors[key] : messages.errors[key];
}

export function settingsRoleLabel(role: string | undefined, messages: SettingsMessages): string {
  if (role === "admin" || role === "participant" || role === "employee") return messages.roles[role];
  return role || messages.roles.unknown;
}
