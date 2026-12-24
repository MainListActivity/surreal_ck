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
  refreshPage: "刷新页面",
  refreshAdvice: "换了网络后，请用刷新页面重新加载安全验证。",
  refreshOpenNotice: "刷新后需重新输入姓名和唯一识别码。",
  refreshDraftNotice: "刷新前会核对本标签页草稿是否已保存。若仍需重新核验，请重新输入姓名和识别码；未提交的异议、收款账户及未上传的文件需重新填写或选择。",
  refreshDraftFailed: "无法确认草稿已保存，可能是浏览器存储不可用。刷新可能丢失未保存的内容。仍要刷新吗？取消可保留当前页面。",
  refreshBusy: "请等待当前保存或上传结束后再刷新。",
  help: "如果多次失败，请在允许的情况下换网络或浏览器重试，也可联系发送链接的管理员。",
};

export type PublicTurnstileMessages = typeof publicTurnstileZh;
