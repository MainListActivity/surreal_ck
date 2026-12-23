import type { BrowserContext, Page } from "@playwright/test";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";

export const testSitekey = "1x00000000000000000000AA";
export const privateFixtureSitekey = "private-widget".repeat(2);
const scriptUrl = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

// 按现有 widget 的 render/reset/remove 契约驱动两段表单。每次点击生成独立的测试回执。
const widget = (sitekey: string) => `
  const widgets = new Map();
  window.turnstile = {
    render(container, options) {
      const id = crypto.randomUUID();
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Turnstile fixture / " + options.action;
      button.onclick = () => {
        if (options.sitekey !== ${JSON.stringify(sitekey)}) return options["error-callback"]();
        button.disabled = true;
        options.callback("XXXX.DUMMY.TOKEN." + options.action + "." + crypto.randomUUID());
      };
      widgets.set(id, button);
      container.append(button);
      return id;
    },
    reset(id) { widgets.get(id).disabled = false; },
    remove(id) { widgets.get(id).remove(); widgets.delete(id); },
  };
`;

export async function installTurnstileFixture(context: BrowserContext, origin: string, sitekey = testSitekey): Promise<void> {
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url === scriptUrl) return route.fulfill({ contentType: "application/javascript", body: widget(sitekey) });
    if (new URL(url).origin === origin) return route.continue();
    return route.abort("blockedbyclient");
  });
}

export function verifyTurnstile(
  page: Page,
  action: typeof PUBLIC_ACTION.claims | typeof PUBLIC_ACTION.claimsWrite | typeof PUBLIC_ACTION.roster,
) {
  return page.getByRole("button", { name: `Turnstile fixture / ${action}`, exact: true }).click();
}
