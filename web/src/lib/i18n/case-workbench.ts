import { messageScope } from "./locale";
import { caseWorkbenchZh } from "./case-workbench.zh";

export const caseWorkbenchCatalog = messageScope(
  caseWorkbenchZh,
  () => import("./case-workbench.en").then(({ caseWorkbenchEn }) => caseWorkbenchEn),
);
