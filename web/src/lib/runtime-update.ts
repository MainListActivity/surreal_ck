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

/** A common check for mounted surfaces, using only the public release manifest. */
export function watchRuntimeRelease(sha: string | undefined, notify: () => void) {
  return watchRelease(sha, document, async () => {
    const response = await fetch("/runtime-version.json", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return response.ok ? response.json() : null;
  }, notify);
}

export function warnUnconfirmedDraftPreservation() {
  const en = document.documentElement.lang.startsWith("en");
  window.alert(en ? "Draft preservation could not be confirmed. Finish or copy your changes before refreshing."
    : "无法确认当前草稿已保留。请先完成或复制内容后再刷新。");
}

export function requestRefresh() {
  const en = document.documentElement.lang.startsWith("en");
  if (document.querySelector('[data-refresh-busy="true"]')) {
    window.alert(en ? "Wait for the import or save to finish." : "正在导入或保存，请完成后再刷新。");
    return;
  }
  if (document.querySelector('[data-refresh-unsafe="true"]')) {
    warnUnconfirmedDraftPreservation();
    return;
  }
  // 分散在各个页面的本地草稿没有统一的 dirty 标志，始终请用户核实。
  if (window.confirm(en ? "Have you saved your changes? Reloading will discard unsaved changes."
    : "请确认已保存所有修改。刷新会丢失未保存的内容，确定刷新吗？")) {
    window.location.reload();
  }
}

export function installUpdateNotice(sha: string | undefined) {
  let failedToLoad = false, loading = false;
  let display: ((failed: boolean) => void) | undefined;
  function show(failed: boolean) {
    if (failed) failedToLoad = true;
    if (display) return display(failedToLoad);
    if (failedToLoad) {
      // A failed/removed release must not need another chunk in order to refresh safely.
      const notice = document.createElement("aside");
      notice.className = "runtime-update";
      notice.setAttribute("role", "alert");
      const en = document.documentElement.lang.startsWith("en");
      notice.textContent = en ? "Page resources failed to load. Refresh to retry." : "页面资源加载失败，请刷新重试";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = en ? "Refresh" : "刷新";
      button.onmousedown = event => event.preventDefault();
      for (const type of ["mouseup", "touchend"] as const) button.addEventListener(type, event => event.stopPropagation(), { passive: true });
      button.onclick = requestRefresh;
      notice.append(button);
      document.body.append(notice);
      display = () => {};
    } else if (!loading) {
      loading = true;
      void import("./runtime-update-notice").then(({ makeRuntimeUpdateNotice }) => {
        if (failedToLoad) return;
        display = makeRuntimeUpdateNotice(requestRefresh);
        display(false);
      }, () => show(true));
    }
  }

  // 不取消拒绝，保留路由自己的错误界面。提示独立于应用挂载树。
  window.addEventListener("vite:preloadError", () => show(true));
  window.addEventListener("unhandledrejection", ({ reason }) => {
    if (/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(String(reason))) show(true);
  });
  const start = () => watchRuntimeRelease(sha, () => show(false));
  if (window.location.pathname === "/auth/callback") {
    // 保持分包错误监听立即生效，首次版本探测不占用换票和选择器的连接。
    window.addEventListener("ck:mounted", start, { once: true });
  } else {
    start();
  }
}
