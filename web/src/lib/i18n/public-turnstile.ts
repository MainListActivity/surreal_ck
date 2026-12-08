import { messageScope } from "./locale";
import { publicTurnstileZh } from "./public-turnstile.zh";

export const publicTurnstileCatalog = messageScope(
  publicTurnstileZh,
  () => import("./public-turnstile.en").then(({ publicTurnstileEn }) => publicTurnstileEn),
);
