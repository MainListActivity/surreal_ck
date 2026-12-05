import { messageScope } from "./locale";
import { caseWorkflowZh } from "./case-workflow.zh";

export const caseWorkflowCatalog = messageScope(
  caseWorkflowZh,
  () => import("./case-workflow.en").then(({ caseWorkflowEn }) => caseWorkflowEn),
);
