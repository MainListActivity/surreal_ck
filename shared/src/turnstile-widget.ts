type Widget = {
  render(element: HTMLElement, options: {
    sitekey: string;
    action: string;
    language?: "zh" | "en";
    callback: (token: string) => void;
    "expired-callback": () => void;
    "timeout-callback": () => void;
    "error-callback": () => void;
  }): string;
  reset(id: string): void;
  remove(id: string): void;
};

export const TURNSTILE_LOAD_FAILED = "安全验证加载失败，请点击“重试”";
export const TURNSTILE_EXPIRED = "安全验证已过期，请点击“重试”重新验证";
export const TURNSTILE_UNAVAILABLE = "安全验证未通过，请点击“重试”";

let loading: Promise<Widget> | undefined;

function loadWidget(): Promise<Widget> {
  const browser = window as Window & { turnstile?: Widget };
  if (browser.turnstile) return Promise.resolve(browser.turnstile);
  return loading ??= new Promise<Widget>((resolve, reject) => {
    const script = document.createElement("script");
    const failed = () => {
      script.remove();
      reject(new Error(TURNSTILE_LOAD_FAILED));
    };
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => browser.turnstile ? resolve(browser.turnstile) : failed();
    script.onerror = failed;
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
}

export type TurnstileHandle = {
  /** 清空当前 token 并让 Cloudflare 重新签发；令牌一次性使用，每次写操作后都应调用。 */
  reset(): void;
  /** 失败、过期或脚本加载失败后的重试入口；脚本未加载时重新加载并渲染。 */
  retry(): void;
  remove(): void;
};

/**
 * 只有 Cloudflare success callback 才会交出非空 token；过期、超时、错误、重置与卸载都先清空 token（fail-closed），
 * 失败类事件同时给出中文提示，由调用方展示重试入口。卸载后的回调全部忽略，避免旧 widget 改写新阶段的 token。
 */
export function mountTurnstile(
  element: HTMLElement, sitekey: string, action: string,
  update: (token: string) => void, failure: (message: string) => void,
  language?: "zh" | "en",
): TurnstileHandle {
  let widget: Widget | undefined;
  let id: string | undefined;
  let disposed = false;
  let mounting = false;
  const live = (fn: () => void) => () => { if (!disposed) fn(); };
  const fail = (message: string) => { update(""); failure(message); };
  const mount = () => {
    if (disposed || mounting || id !== undefined) return;
    mounting = true;
    void loadWidget().then(api => {
      mounting = false;
      if (disposed) return;
      widget = api;
      id = api.render(element, {
        sitekey,
        action,
        ...(language ? { language } : {}),
        callback: token => { if (!disposed) { failure(""); update(token); } },
        "expired-callback": live(() => fail(TURNSTILE_EXPIRED)),
        "timeout-callback": live(() => fail(TURNSTILE_EXPIRED)),
        "error-callback": live(() => fail(TURNSTILE_UNAVAILABLE)),
      });
    }).catch(() => {
      mounting = false;
      if (!disposed) fail(TURNSTILE_LOAD_FAILED);
    });
  };
  mount();
  return {
    reset() {
      if (disposed) return;
      update("");
      if (id !== undefined) widget?.reset(id);
    },
    retry() {
      if (disposed) return;
      update("");
      failure("");
      if (id !== undefined) widget?.reset(id);
      else mount();
    },
    remove() {
      if (disposed) return;
      disposed = true;
      if (id !== undefined) widget?.remove(id);
    },
  };
}
