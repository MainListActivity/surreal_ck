import { browserSessionEn } from "./browser-session.en";
import { browserSessionZh } from "./browser-session.zh";

/** Small, static copy: a retired tab must show the notice even if the login
 * screen's lazy chunk is not available on the current connection. */
export const browserSessionCopy = { zh: browserSessionZh, en: browserSessionEn };
