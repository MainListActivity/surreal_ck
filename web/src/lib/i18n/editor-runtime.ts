import { currentLocale } from "./locale";
import { editorRuntimeZh } from "./editor-runtime.zh";
import { editorRuntimeEn } from "./editor-runtime.en";

export function editorRuntime(language = currentLocale.current) {
  return language === "en" ? editorRuntimeEn : editorRuntimeZh;
}
