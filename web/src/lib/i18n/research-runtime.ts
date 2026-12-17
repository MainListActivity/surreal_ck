import { currentLocale } from "./locale";
import { researchRuntimeZh } from "./research-runtime.zh";
import { researchRuntimeEn } from "./research-runtime.en";

export function researchRuntime(language = currentLocale.current) {
  return language === "en" ? researchRuntimeEn : researchRuntimeZh;
}
