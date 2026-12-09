// 营销站 RUM 注入：defer 执行不阻塞渲染；采集本身在页面隐藏时才上报。
import { initRum } from "@surreal-ck/shared/rum-client";
import { initRumError } from "@surreal-ck/shared/rum-error-client";
import { RUM_PATH } from "@surreal-ck/shared/rum-constants";
import { RUM_ERROR_PATH } from "@surreal-ck/shared/rum-constants";

const template = document.documentElement.dataset.rumTemplate;
const lang = document.documentElement.lang?.startsWith("zh") ? "zh" : "en";
if (template) {
  initRumError({
    endpoint: `https://l.maplayer.top${RUM_ERROR_PATH}`,
    pathTemplate: template,
    lang,
  });
  initRum({
    endpoint: `https://l.maplayer.top${RUM_PATH}`,
    pathTemplate: template,
    lang,
    sampleRate: Number(import.meta.env.PUBLIC_RUM_SAMPLE_RATE ?? "") || undefined,
  });
}
