import { redactClaimPortalLinks } from "@surreal-ck/shared/creditor-announcements";
import { Marked } from "marked";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const markdown = new Marked({
  breaks: true,
  renderer: {
    // 只渲染解析器生成的 Markdown 标签，图片只展示说明文字。
    html: ({ text }) => escapeHtml(text),
    image: ({ text }) => escapeHtml(text),
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!URL.canParse(href)) return label;
      const url = new URL(href);
      if (!["https:", "http:", "mailto:", "tel:"].includes(url.protocol) || url.username || url.password) return label;
      if (redactClaimPortalLinks(url.href) !== url.href) return label;
      return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
  },
});

export function renderAnnouncementMarkdown(body: string): string {
  return markdown.parse(redactClaimPortalLinks(body), { async: false });
}
