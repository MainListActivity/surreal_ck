import { messageScope } from "./locale";
import { billingZh } from "./billing.zh";

export const billingCatalog = messageScope(billingZh, () => import("./billing.en").then(({ billingEn }) => billingEn));
