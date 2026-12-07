import { deliveryZh } from "./delivery.zh";
import { messageScope } from "./locale";

export const deliveryCatalog = messageScope(deliveryZh, () => import("./delivery.en").then(({ deliveryEn }) => deliveryEn));
