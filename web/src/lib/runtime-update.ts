const interval = 300_000;
const validSha = /^[a-f0-9]{40}$/;

export function watchRelease(sha: string | undefined, doc: Document, read: () => Promise<unknown>, notify: () => void) {
  if (!sha || !validSha.test(sha)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let last = -Infinity;
  let stopped = false;

  function stop() {
    stopped = true;
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange", schedule);
  }

  async function check() {
    if (doc.hidden || stopped || pending) return;
    pending = true;
    last = Date.now();
    try {
      const data = await read();
      if (data && typeof data === "object" && "sha" in data && typeof data.sha === "string"
        && validSha.test(data.sha) && data.sha !== sha && !stopped) {
        stop();
        notify();
      }
    } catch { /* 网络异常或 SPA 回退时等下个周期。 */ }
    finally { pending = false; }
  }

  function schedule() {
    clearTimeout(timer);
    if (doc.hidden || stopped) return;
    // 快速切换标签页最多每分钟请求一次，保留原定检查期限。
    if (Date.now() - last >= 60_000) void check();
    timer = setTimeout(schedule, Math.max(0, last + interval - Date.now()));
  }

  doc.addEventListener("visibilitychange", schedule);
  schedule();
  return stop;
}

export const REFRESH_BUSY_SELECTOR = '[data-refresh-busy="true"]';
export const UNSAVED_WORK_SELECTOR = '[data-unsaved="true"]';

export function isRefreshBusy(doc: Document = document): boolean {
  return Boolean(doc.querySelector(REFRESH_BUSY_SELECTOR));
}

export function hasUnsavedWork(doc: Document = document): boolean {
  return Boolean(doc.querySelector(UNSAVED_WORK_SELECTOR));
}

export function requestRefresh() {
  const en = document.documentElement.lang.startsWith("en");
  if (isRefreshBusy(document)) {
    window.alert(en ? "Wait for the import or save to finish." : "正在导入或保存，请完成后再刷新。");
    return;
  }
  if (hasUnsavedWork(document)) {
    if (window.confirm(en
      ? "You have unsaved changes on this page. Refreshing now will discard them. Save first, or continue refreshing anyway?"
      : "检测到当前页面有未保存的内容。直接刷新会丢失这些更改，建议先保存。仍要刷新吗？")) {
      window.location.reload();
    }
    return;
  }
  // 分散在各个页面的本地草稿可能尚未统一标注，仍请用户核实。
  if (window.confirm(en ? "Have you saved your changes? Reloading will discard unsaved changes."
    : "请确认已保存所有修改。刷新会丢失未保存的内容，确定刷新吗？")) {
    window.location.reload();
  }
}

export function installUpdateNotice(sha: string | undefined) {
  const notice = document.createElement("aside");
  notice.className = "runtime-update";
  notice.setAttribute("role", "status");
  const message = document.createElement("span");
  const button = document.createElement("button");
  button.type = "button";
  button.onmousedown = event => event.preventDefault();
  // 网格在 document 的 mouseup/touchend 上结束外部编辑。不要让提示按钮
  // 在确认刷新前提交或丢弃草稿；保留触屏合成 click、键盘及原生确认。
  for (const type of ["mouseup", "touchend"] as const) {
    button.addEventListener(type, event => event.stopPropagation(), { passive: true });
  }
  button.onclick = requestRefresh;
  notice.append(message, button);

  let failedToLoad = false;
  function show(failed: boolean) {
    // 版本探测可能晚于旧分包的 404；已知加载故障不能降级成普通的版本通知。
    failedToLoad ||= failed;
    const en = document.documentElement.lang.startsWith("en");
    const unsavedOrBusy = hasUnsavedWork(document) || isRefreshBusy(document);
    message.textContent = failedToLoad
      ? unsavedOrBusy
        ? (en ? "Page resources failed to load. Save your unsaved changes before refreshing." : "页面资源加载失败，检测到未保存的内容，请先保存后再刷新")
        : (en ? "Page resources failed to load. Refresh to retry." : "页面资源加载失败，请刷新重试")
      : (en ? "A new version is available. Refresh to update." : "有新版本，刷新后生效");
    button.textContent = en ? "Refresh" : "刷新";
    if (!notice.isConnected) document.body.append(notice);
  }

  // 不取消拒绝，保留路由自己的错误界面。提示独立于应用挂载树。
  window.addEventListener("vite:preloadError", () => show(true));
  window.addEventListener("unhandledrejection", ({ reason }) => {
    if (/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(String(reason))) show(true);
  });
  const start = () => watchRelease(sha, document, async () => {
    const response = await fetch("/runtime-version.json", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return response.ok ? response.json() : null;
  }, () => show(false));
  if (window.location.pathname === "/auth/callback") {
    // 保持分包错误监听立即生效，首次版本探测不占用换票和选择器的连接。
    window.addEventListener("ck:mounted", start, { once: true });
  } else {
    start();
  }
}
