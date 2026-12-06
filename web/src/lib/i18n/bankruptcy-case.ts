import { messageScope } from "./locale";
import { bankruptcyCaseZh } from "./bankruptcy-case.zh";

export const bankruptcyCaseCatalog = messageScope(
  bankruptcyCaseZh,
  () => import("./bankruptcy-case.en").then(({ bankruptcyCaseEn }) => bankruptcyCaseEn),
);
