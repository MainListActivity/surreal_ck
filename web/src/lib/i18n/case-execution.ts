import { caseExecutionZh } from "./case-execution.zh";
import { messageScope } from "./locale";

export const caseExecutionCatalog = messageScope(caseExecutionZh, () => import("./case-execution.en").then(({ caseExecutionEn }) => caseExecutionEn));
