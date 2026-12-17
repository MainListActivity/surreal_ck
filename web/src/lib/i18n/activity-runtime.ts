import { currentLocale } from "./locale";
import { activityRuntimeZh } from "./activity-runtime.zh";
import { activityRuntimeEn } from "./activity-runtime.en";

export function activityRuntime(language = currentLocale.current) {
  return language === "en" ? activityRuntimeEn : activityRuntimeZh;
}
