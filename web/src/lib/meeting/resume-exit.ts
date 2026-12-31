// 只在会议路由启动时撤销本标签页的延迟离会，不等待数据库连接或设备授权。
export function cancelExitOnReload(): void {
  try {
    if ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type !== "reload") return;
    const seat: { scope: string; key: string; at: number } | null =
      JSON.parse(sessionStorage.getItem("ck.meeting-refresh") ?? "null");
    if (!seat?.key || Date.now() - seat.at >= 5000 || !navigator.serviceWorker) return;
    void navigator.serviceWorker.getRegistration(seat.scope).then(reg => {
      if (reg && reg.scope === seat.scope) reg.active?.postMessage({ key: seat.key });
    }).catch(() => {});
  } catch { /* 本标签页禁止访问存储时，交由原席位期限收敛。 */ }
}
