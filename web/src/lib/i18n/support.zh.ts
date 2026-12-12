import { formatFeedbackReceiptReply } from "../product-feedback";

export const supportZh = {
  name: "吉吉客服",
  title: "吉吉客服 · 意见反馈",
  close: "关闭吉吉客服",
  contact: "联系方式（可选）",
  contactPlaceholder: "联系方式（微信/手机/邮箱，可选）",
  feedback: "产品意见或问题反馈",
  feedbackPlaceholder: "输入产品建议或问题反馈",
  privacy: "仅提交你发送的消息与脱敏页面路径，不读取页面填报数据",
  sending: "发送中",
  send: "发送",
  error: "发送失败，请稍后重试",
  welcome: "你好！我是吉吉客服。使用中遇到任何不便或有改进建议，直接发消息给我即可，研发团队会定期查看整理。",
  receipt: (id: string) => formatFeedbackReceiptReply(id),
};
