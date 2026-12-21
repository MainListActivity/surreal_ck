import type { Locale } from "./locale";
import { trialTextEn } from "./trial-text.en";
import { trialTextZh } from "./trial-text.zh";

// 仅匹配已知的合成夹具名称和服务端固定说明。其他自定义内容保留原值。
export function trialText(value: string, language: Locale): string {
  // 兼容仍在使用旧服务端固定说明的工作区；不重写其他自定义内容。
  const legacyRetention = "到期直接进入保留模式，自己的成果保留；全文和追问使用当前权限。新付费来源不继承旧试用余额。";
  if (value === legacyRetention) return language === "zh" ? trialTextZh.retention : trialTextEn.retention;
  if (language === "zh") return value;
  const key = (Object.keys(trialTextZh) as Array<keyof typeof trialTextZh>)
    .find(key => trialTextZh[key] === value);
  return key ? trialTextEn[key] : value;
}
