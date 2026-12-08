import { messageScope } from "./locale";
import { templateCheckRulesZh } from "./template-check-rules.zh";

export const templateCheckRulesCatalog = messageScope(
  templateCheckRulesZh,
  () => import("./template-check-rules.en").then(({ templateCheckRulesEn }) => templateCheckRulesEn),
);
