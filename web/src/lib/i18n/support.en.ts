import type { supportZh } from "./support.zh";

export const supportEn = {
  name: "Jiji Support",
  title: "Jiji Support · Feedback",
  close: "Close Jiji Support",
  contact: "Contact details (optional)",
  contactPlaceholder: "WeChat, phone, or email (optional)",
  feedback: "Product feedback or issue",
  feedbackPlaceholder: "Enter your feedback or describe an issue",
  privacy: "Only your message and a sanitized page path are submitted. Form data is not read.",
  sending: "Sending…",
  send: "Send",
  error: "Could not send feedback. Please try again.",
  welcome: "Hi, I’m Jiji Support. Send us any issues or suggestions. Our team reviews feedback regularly.",
  receipt: (id: string) => `Thanks for your feedback. Your reference number is #${id.slice(0, 8)}.`,
} satisfies typeof supportZh;
