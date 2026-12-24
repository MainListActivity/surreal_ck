export const publicTurnstileZh = {
  retry: "重试",
  unconfigured: "安全验证暂未配置。",
  loading: "正在加载安全验证…",
  ready: "请完成安全验证。如果组件没有显示，可重试。",
  loadTimeout: "安全验证加载超时，请重试。",
  loadFailed: "安全验证加载失败，可能是网络受限或资源被拦截，请重试。",
  renderFailed: "安全验证组件无法显示，请重试。",
  configurationError: "安全验证配置有误，请联系发送链接的管理员。",
  expired: "安全验证已过期，请重试。",
  verificationFailed: "安全验证未通过，请重试。",
  help: "如果多次失败，请在允许的情况下换网络或浏览器重试，也可联系发送链接的管理员。",
};

export type PublicTurnstileMessages = typeof publicTurnstileZh;
