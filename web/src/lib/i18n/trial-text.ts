import type { Locale } from "./locale";
import { trialTextEn } from "./trial-text.en";
import { trialTextZh } from "./trial-text.zh";

// 仅匹配已知的合成夹具名称和服务端固定说明。其他自定义内容保留原值。
export function trialText(value: string, language: Locale): string {
  if (language === "zh") return value;
  const key = (Object.keys(trialTextZh) as Array<keyof typeof trialTextZh>)
    .find(key => trialTextZh[key] === value);
  return key ? trialTextEn[key] : value;
}
