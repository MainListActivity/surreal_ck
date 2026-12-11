// 营销站 RUM 注入：defer 执行不阻塞渲染；采集本身在页面隐藏时才上报。
import { initRum } from "@surreal-ck/shared/rum-client";
import { initRumError } from "@surreal-ck/shared/rum-error-client";
import { RUM_PATH, RUM_ERROR_PATH, type RumRouteTemplate } from "@surreal-ck/shared/rum-constants";

// 与应用同一契约：构建期 emit 的 runtime-version.json，惰性拉取一次（best-effort，失败不影响采集）。
let cachedSha: string | undefined;
let shaInflight: Promise<string> | undefined;
function loadReleaseSha(fetchImpl: typeof fetch = fetch): Promise<string> {
  if (cachedSha !== undefined) return Promise.resolve(cachedSha);
  if (!shaInflight) {
    shaInflight = (async () => {
      try {
        const response = await fetchImpl("/runtime-version.json", { signal: AbortSignal.timeout(2500) });
        if (!response.ok) return "";
        const body = await response.json() as { sha?: unknown };
        if (typeof body?.sha === "string" && /^[a-f\d]{40}$/iu.test(body.sha)) {
          cachedSha = body.sha.slice(0, 12);
          return cachedSha;
        }
        return "";
      } catch {
        return "";
      } finally {
        shaInflight = undefined;
      }
    })();
  }
  return shaInflight;
}
void loadReleaseSha();

// BaseLayout 在生成页面时已把路径归入枚举；不重复将枚举打包到首屏 JS。
// 属性缺失时不启动采集。Worker 的严格请求 schema 始终再次校验。
const template = document.documentElement.dataset.rumTemplate as RumRouteTemplate | undefined;
const lang = document.documentElement.lang?.startsWith("zh") ? "zh" : "en";
if (template) {
  initRumError({
    endpoint: `https://l.maplayer.top${RUM_ERROR_PATH}`,
    pathTemplate: template,
    lang,
    releaseSha: () => cachedSha,
  });
  initRum({
    endpoint: `https://l.maplayer.top${RUM_PATH}`,
    pathTemplate: template,
    lang,
    sampleRate: Number(import.meta.env.PUBLIC_RUM_SAMPLE_RATE ?? "") || undefined,
  });
}
