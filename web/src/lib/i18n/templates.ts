import { messageScope } from "./locale";
import { templatesZh } from "./templates.zh";

export const templatesCatalog = messageScope(
  templatesZh,
  () => import("./templates.en").then(({ templatesEn }) => templatesEn),
);
