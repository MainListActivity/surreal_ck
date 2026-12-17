import { currentLocale } from "./locale";
import { meetingRuntimeZh } from "./meeting-runtime.zh";
import { meetingRuntimeEn } from "./meeting-runtime.en";

export function meetingRuntime(language = currentLocale.current) {
  return language === "en" ? meetingRuntimeEn : meetingRuntimeZh;
}
