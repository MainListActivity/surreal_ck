import { messageScope } from "./locale";
import { observerZh } from "./observer.zh";

export const observerCatalog = messageScope(observerZh, () => import("./observer.en").then(({ observerEn }) => observerEn));
