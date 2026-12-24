type Widget = {
  render(element: HTMLElement, options: {
    sitekey: string;
    action: string;
    language?: "zh" | "en";
    callback: (token: string) => void;
    "expired-callback": () => void;
    "timeout-callback": () => void;
    "error-callback": (code?: string) => void;
  }): string;
  reset(id: string): void;
  remove(id: string): void;
};

export const TURNSTILE_LOAD_FAILED = "安全验证加载失败，请点击“重试”";
export const TURNSTILE_EXPIRED = "安全验证已过期，请点击“重试”重新验证";
export const TURNSTILE_UNAVAILABLE = "安全验证未通过，请点击“重试”";
export const TURNSTILE_LOAD_TIMEOUT = "安全验证加载超时，请点击“重试”";
export const TURNSTILE_RENDER_FAILED = "安全验证组件无法显示，请点击“重试”";
export const TURNSTILE_CONFIGURATION_ERROR = "安全验证配置有误，请联系管理员";
const LOAD_TIMEOUT_MS = 15_000;

export type TurnstileFailure = "loadFailed" | "loadTimeout" | "renderFailed" | "configurationError" | "expired" | "verificationFailed";
export type TurnstileState = "loading" | "ready" | "verified" | TurnstileFailure;
const failureMessages: Record<TurnstileFailure, string> = {
  loadFailed: TURNSTILE_LOAD_FAILED,
  loadTimeout: TURNSTILE_LOAD_TIMEOUT,
  renderFailed: TURNSTILE_RENDER_FAILED,
  configurationError: TURNSTILE_CONFIGURATION_ERROR,
  expired: TURNSTILE_EXPIRED,
  verificationFailed: TURNSTILE_UNAVAILABLE,
};

class LoadError extends Error {
  constructor(readonly reason: "loadFailed" | "loadTimeout") { super(failureMessages[reason]); }
}

// Known configuration errors are not described as a failed human challenge. Do
// not expose provider codes or configuration details in the page.
function widgetError(code?: string): TurnstileFailure {
  switch (code) {
    case "110100": case "110110": case "110200": case "400020": case "400021": case "400070":
      return "configurationError";
    case "110600": case "110620": return "expired";
    case "200500": return "loadFailed";
    default: return "verificationFailed";
  }
}

let loading: Promise<Widget> | undefined;

function loadWidget(): Promise<Widget> {
  const browser = window as Window & { turnstile?: Widget };
  if (browser.turnstile) return Promise.resolve(browser.turnstile);
  return loading ??= new Promise<Widget>((resolve, reject) => {
    const script = document.createElement("script");
    let settled = false;
    const finish = (api?: Widget, reason: "loadFailed" | "loadTimeout" = "loadFailed") => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      script.onload = script.onerror = null;
      if (api) resolve(api);
      else {
        script.remove();
        reject(new LoadError(reason));
      }
    };
    const deadline = setTimeout(() => finish(undefined, "loadTimeout"), LOAD_TIMEOUT_MS);
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => finish(browser.turnstile);
    script.onerror = () => finish();
    try { document.head.append(script); } catch { finish(); }
  }).finally(() => { loading = undefined; });
}

export type TurnstileHandle = {
  /** 清空当前 token 并让 Cloudflare 重新签发；令牌一次性使用，每次写操作后都应调用。 */
  reset(): void;
  /** 显式重试时创建新的组件；旧组件的回调不会影响本次验证。 */
  retry(): void;
  remove(): void;
};

/** Only the provider's success callback for the current mounted widget may
 * publish a token. A timed-out, failed or removed attempt cannot publish one.
 */
export function mountTurnstile(
  element: HTMLElement, sitekey: string, action: string,
  update: (token: string) => void, failure: (message: string) => void,
  language?: "zh" | "en", reportState: (state: TurnstileState) => void = () => {},
): TurnstileHandle {
  let widget: Widget | undefined;
  let id: string | undefined;
  let disposed = false;
  let mounting = false;
  let generation = 0;
  const current = (attempt: number) => !disposed && generation === attempt;
  const removeWidget = (api: Widget | undefined, widgetId: string | undefined) => {
    if (widgetId !== undefined) {
      try { api?.remove(widgetId); } catch { /* A stale provider callback still cannot publish a token. */ }
    }
  };
  const invalidate = () => {
    generation++;
    mounting = false;
    const oldWidget = widget;
    const oldId = id;
    widget = undefined;
    id = undefined;
    removeWidget(oldWidget, oldId);
    // This element is reserved for the widget; render may have inserted partial
    // DOM before throwing without returning an id.
    element.replaceChildren();
  };
  const fail = (attempt: number, reason: TurnstileFailure) => {
    if (!current(attempt)) return;
    invalidate();
    update("");
    failure(failureMessages[reason]);
    reportState(reason);
  };
  const mount = () => {
    if (disposed || mounting || id !== undefined) return;
    mounting = true;
    const attempt = ++generation;
    failure("");
    reportState("loading");
    void loadWidget().then(api => {
      if (!current(attempt)) return;
      let rendered: string;
      try {
        rendered = api.render(element, {
          sitekey,
          action,
          ...(language ? { language } : {}),
          callback: token => {
            if (current(attempt) && id !== undefined) {
              if (typeof token !== "string" || !token) { fail(attempt, "verificationFailed"); return; }
              failure("");
              update(token);
              reportState("verified");
            }
          },
          "expired-callback": () => fail(attempt, "expired"),
          "timeout-callback": () => fail(attempt, "expired"),
          "error-callback": code => fail(attempt, widgetError(code)),
        });
      } catch {
        fail(attempt, "renderFailed");
        return;
      }
      // A provider may synchronously report an error while render is returning.
      if (!current(attempt)) {
        removeWidget(api, rendered);
        if (!mounting && id === undefined) element.replaceChildren();
        return;
      }
      if (typeof rendered !== "string" || !rendered) {
        fail(attempt, "renderFailed");
        return;
      }
      widget = api;
      id = rendered;
      mounting = false;
      reportState("ready");
    }).catch((error: unknown) => {
      fail(attempt, error instanceof LoadError ? error.reason : "loadFailed");
    });
  };
  mount();
  return {
    reset() {
      if (disposed) return;
      update("");
      if (id !== undefined) {
        failure("");
        reportState("ready");
        try { widget?.reset(id); } catch { fail(generation, "renderFailed"); }
      }
    },
    retry() {
      if (disposed || mounting) return;
      invalidate();
      update("");
      mount();
    },
    remove() {
      if (disposed) return;
      disposed = true;
      invalidate();
    },
  };
}
