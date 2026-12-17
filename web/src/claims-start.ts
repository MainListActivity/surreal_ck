const shell = document.getElementById("claim-start");

// 先画出文档自带的可编辑字段，再下载表单、浏览器核验和业务模块。
// 不比较网络、Cookie 或登录状态，冷访问、旧浏览器同样先拿到输入框。
if (shell?.dataset.link === "valid") {
  const load = () => {
    void import("./claims-startup").then(({ startClaimsPortal }) => startClaimsPortal(shell)).catch(() => {
      shell.dataset.load = "failed";
    });
  };
  if (document.visibilityState === "visible") requestAnimationFrame(() => requestAnimationFrame(load));
  else setTimeout(load, 0);
}
