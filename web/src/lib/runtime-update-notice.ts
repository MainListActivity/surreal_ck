/** The normal update prompt is only loaded when there is something to tell the user. */
export function makeRuntimeUpdateNotice(refresh: () => void): (failed: boolean) => void {
  const notice = document.createElement("aside");
  notice.className = "runtime-update";
  notice.setAttribute("role", "status");
  const message = document.createElement("span");
  const button = document.createElement("button");
  button.type = "button";
  button.onmousedown = event => event.preventDefault();
  // Do not commit or discard in-progress grid edits before the normal refresh confirmation.
  for (const type of ["mouseup", "touchend"] as const) {
    button.addEventListener(type, event => event.stopPropagation(), { passive: true });
  }
  button.onclick = refresh;
  notice.append(message, button);
  return failed => {
    const en = document.documentElement.lang.startsWith("en");
    notice.toggleAttribute("data-release-ready", !failed);
    message.textContent = failed
      ? (en ? "Page resources failed to load. Refresh to retry." : "页面资源加载失败，请刷新重试")
      : (en ? "A new version is available. Refresh to update." : "有新版本，刷新后生效");
    button.textContent = en ? "Refresh" : "刷新";
    if (!notice.isConnected) document.body.append(notice);
  };
}
