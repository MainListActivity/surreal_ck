import { getWebRuntimeConfig } from "../runtime-config";
import type { WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";

export const DEFAULT_FEEDBACK_ENDPOINT = "https://company.maplayer.top";
export const DEFAULT_FEEDBACK_PRODUCT = "surreal_ck";

const WORKSPACE_PAGES = new Set([
  "home", "docs", "content", "templates", "dashboard", "office", "meeting", "case",
  "admin", "admin-console", "settings", "trash",
]);
const STATIC_PATHS = new Set([
  "/meeting/roster", "/meeting/guest", "/auth/login", "/discover", "/form", "/form-success", "/trial/", "/",
]);

/** 只保留可识别的页面结构，不把工作区名、资源标识或令牌发送给客服。 */
export function sanitizeFeedbackPageUrl(origin: string, pathname: string): string {
  const path = `/${pathname.split(/[?#]/u, 1)[0]!.replace(/^\/+/, "")}`;
  // 编码斜杠仍可能分隔路由，先逐层解码并拆分，再识别敏感路由。
  let segments = path.split("/").slice(1);
  for (let depth = 0; depth < 20; depth += 1) {
    const next = segments.flatMap((segment) => {
      const separators = segment.replace(/%2f|%5c/giu, "/");
      let decoded: string;
      try { decoded = decodeURIComponent(separators); } catch { decoded = separators.replace(/%25/giu, "%"); }
      return decoded.split(/[\\/]/u);
    });
    if (next.length === segments.length && next.every((segment, index) => segment === segments[index])) break;
    segments = next;
    // 异常深度的反复编码无法安全识别，直接退回根路径。
    if (depth === 19) return `${origin}/`;
  }
  const [first, , third, , fifth] = segments;
  let safePath: string;
  if (first === "claims" || first === "announcements") {
    safePath = `/${first}`;
  } else if (first === "billing") {
    safePath = segments.includes("quota") ? "/billing/quota" : "/billing";
  } else if (first === "w") {
    if (third === "wb" && fifth === "sheet") safePath = "/w/wb/sheet";
    else if (third === "wb") safePath = "/w/wb";
    else if (third === "content" && segments.length >= 4) safePath = "/w/content";
    else if (segments.length === 3 && third && WORKSPACE_PAGES.has(third)) safePath = third === "home" ? "/w" : `/w/${third}`;
    else safePath = "/w";
  } else if (STATIC_PATHS.has(path)) {
    safePath = path;
  } else {
    safePath = `/${segments.map((segment) => {
      if (segment.length >= 16 || segment === "." || segment === ".." || /[\\/]/u.test(segment)) return "_";
      return encodeURIComponent(segment);
    }).join("/")}`;
  }
  return `${origin}${safePath}`;
}

let runtimeVersion: string | undefined;
let runtimeVersionPending: Promise<string> | undefined;

export function loadRuntimeVersionShort(fetchImpl: typeof fetch = fetch): Promise<string> {
  if (runtimeVersion !== undefined) return Promise.resolve(runtimeVersion);
  if (runtimeVersionPending) return runtimeVersionPending;
  runtimeVersionPending = (async () => {
    try {
      const response = await fetchImpl("/runtime-version.json", { signal: AbortSignal.timeout(2500) });
      if (!response.ok) return "";
      const data: unknown = await response.json();
      if (typeof data === "object" && data !== null && "sha" in data && typeof data.sha === "string" && /^[a-f\d]{40}$/iu.test(data.sha)) {
        runtimeVersion = data.sha.slice(0, 12);
        return runtimeVersion;
      }
      return "";
    } catch {
      return "";
    } finally {
      runtimeVersionPending = undefined;
    }
  })();
  return runtimeVersionPending;
}

export function isExplicitProductFeedback(text: string): boolean {
  const input = text.trimStart();
  if (/(?:改为|修改[^\n]{0,40}字段|更新记录|删除记录|打开工作簿|创建图表|生成看板|按[^\n]{0,40}汇总)/u.test(input)) return false;
  return /^(?:@(?:吉吉)?客服|产品建议|功能建议|意见反馈|问题反馈|提个(?:建议|意见|需求)|给(?:你们|系统)提个|反馈(?:一个|个)(?:系统|产品|页面|bug))/iu.test(input);
}

export function formatFeedbackReceiptReply(receiptId: string): string {
  return `已收到你的反馈，吉吉客服已转交产品研发团队定期整理。感谢你的建议！回执短号 #${receiptId.slice(0, 8)}`;
}

type FeedbackSenderOptions = {
  fetch?: typeof fetch;
  endpoint?: string;
  product?: string;
  getPage?: () => string;
  getVersion?: () => Promise<string>;
  getMode?: () => WebRuntimeConfig["mode"] | undefined;
};

type FeedbackInput = { text: string; contact?: string };

export function createProductFeedbackSender(options: FeedbackSenderOptions = {}) {
  const getMode = options.getMode ?? (() => getWebRuntimeConfig()?.mode);
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = (options.endpoint ?? DEFAULT_FEEDBACK_ENDPOINT).replace(/\/+$/u, "");
  const product = options.product ?? DEFAULT_FEEDBACK_PRODUCT;
  const getPage = options.getPage ?? (() => sanitizeFeedbackPageUrl(location.origin, location.pathname));
  const getVersion = options.getVersion ?? (() => loadRuntimeVersionShort(fetchImpl));
  let draft: { signature: string; requestKey: string } | undefined;

  return {
    async submit(input: FeedbackInput): Promise<{ id: string }> {
      if (getMode() !== "hosted") throw new Error("此部署未开启产品反馈");
      const text = input.text.trim();
      const contact = (input.contact ?? "").trim();
      if (!text || text.length > 6000) throw new Error("请输入 1 到 6000 字的反馈内容");
      if (contact.length > 200) throw new Error("联系方式不能超过 200 字");
      const page = getPage().trim();
      const signature = JSON.stringify([text, contact, page]);
      if (!draft || draft.signature !== signature) draft = { signature, requestKey: crypto.randomUUID() };
      const requestKey = draft.requestKey;
      let response: Response;
      try {
        const version = await getVersion();
        response = await fetchImpl(`${endpoint}/api/feedback/${product}`, {
          method: "POST",
          credentials: "omit",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestKey, text, page, version, contact }),
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new Error("提交失败，请检查网络后重试");
      }
      if (response.status === 429) throw new Error("提交太频繁了，请稍后再试");
      let body: unknown;
      try { body = await response.json(); } catch { body = null; }
      if (response.status === 202 && typeof body === "object" && body !== null && "ok" in body && body.ok === true
        && "result" in body && typeof body.result === "object" && body.result !== null && "id" in body.result
        && typeof body.result.id === "string" && body.result.id) {
        if (draft?.requestKey === requestKey) draft = undefined;
        return { id: body.result.id };
      }
      const message = typeof body === "object" && body !== null && "error" in body
        && typeof body.error === "object" && body.error !== null && "message" in body.error
        && typeof body.error.message === "string" ? body.error.message : "提交失败，请稍后重试";
      throw new Error(message);
    },
  };
}
