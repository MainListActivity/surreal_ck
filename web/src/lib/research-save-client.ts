import { researchRuntime } from "./i18n/research-runtime";
import { apiNotice, checkQuotaResponse, notifyQuota } from "./quota/rejection";
/**
 * RR-012 资源保存确认动作的 SSE 客户端。
 *
 * 这是后端少数保留 endpoint 之一（embedding key 在服务端）；
 * 其余资源读写由浏览器直连 SurrealDB。事件解析容忍未知事件（向前兼容）。
 */
import { parseResearchSaveEvent, type ResearchSaveEvent } from "@surreal-ck/shared";
import { getToken as defaultGetToken } from "./auth";

export type ResearchSaveClientOptions = {
  baseUrl?: string;
  getToken?: () => string | null;
  fetchImpl?: typeof fetch;
};

export type ResearchSaveClient = {
  /** 发起一次保存动作；事件按服务端顺序回调，流结束后 resolve。HTTP 失败直接抛错。 */
  save(request: unknown, onEvent: (event: ResearchSaveEvent) => void): Promise<void>;
  /** 断线查回：只回存在性与资源 id（服务端限定只能查自己的，键绑主体+会话）。HTTP 失败抛错。 */
  saveStatus(input: { saveId: string; sessionId: string }): Promise<{ exists: boolean; resourceId?: string }>;
};

function parseSseBlock(block: string): ResearchSaveEvent | null {
  const dataLines = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  if (dataLines.length === 0) return null;
  try {
    const raw: unknown = JSON.parse(dataLines.join("\n"));
    const event = parseResearchSaveEvent(raw);
    if (event?.kind === "error") {
      // 旧版 SSE 只传 message，只认配额拒绝标记，不向提示透传正文。
      const legacy = event.stage === "persisting"
        ? event.message.match(/\bquota[-_](?:exceeded|(?:fields|records|sheets)-exceeded)\b/u)?.[0]
        : undefined;
      const exceeded = event.stage === "persisting" && /^quota exceeded(?:$|[:. ])/iu.test(event.message);
      notifyQuota(apiNotice(raw) ?? apiNotice(exceeded ? "quota_exceeded" : legacy ?? event.message));
    }
    return event;
  } catch {
    return null;
  }
}

export function createResearchSaveClient(options: ResearchSaveClientOptions = {}): ResearchSaveClient {
  const getToken = options.getToken ?? defaultGetToken;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? "";

  return {
    async save(request, onEvent) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      const token = getToken();
      if (token) headers.authorization = `Bearer ${token}`;

      const response = await fetchImpl(`${baseUrl}/api/resources/research/save`, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
      });
      if (!response.ok || !response.body) {
        await checkQuotaResponse(response);
        throw new Error(researchRuntime().saveFailed(response.status));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const flush = (chunk: string) => {
        buffer += chunk;
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const event = parseSseBlock(block);
          if (event) onEvent(event);
          separator = buffer.indexOf("\n\n");
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        flush(decoder.decode(value, { stream: true }));
      }
      flush(decoder.decode());
    },

    async saveStatus(input) {
      const headers: Record<string, string> = {};
      const token = getToken();
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetchImpl(`${baseUrl}/api/resources/research/save-status?saveId=${encodeURIComponent(input.saveId)}&sessionId=${encodeURIComponent(input.sessionId)}`, {
        method: "GET",
        headers,
      });
      if (!response.ok) {
        throw new Error(researchRuntime().checkFailed(response.status));
      }
      const body = (await response.json()) as { exists?: boolean; resourceId?: string };
      return { exists: body.exists === true, resourceId: typeof body.resourceId === "string" ? body.resourceId : undefined };
    },
  };
}
