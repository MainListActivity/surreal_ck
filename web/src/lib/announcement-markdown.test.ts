import { expect, test } from "bun:test";
import { renderAnnouncementMarkdown } from "./announcement-markdown";

test("公告 Markdown 保留标题、列表和公开链接，转义原始 HTML", () => {
  const html = renderAnnouncementMarkdown([
    "## 申报事项", "", "1. **按期**申报", "", "[公开说明](https://example.test/guide?q=1&v=2)",
    "", '<b data-example="test">说明</b>',
  ].join("\n"));
  expect(html).toContain("<h2>申报事项</h2>");
  expect(html).toContain("<li><strong>按期</strong>申报</li>");
  expect(html).toContain('href="https://example.test/guide?q=1&amp;v=2" target="_blank" rel="noopener noreferrer"');
  expect(html).toContain("&lt;b");
  expect(html).not.toContain("<b data-example");
});

test("公告预览和公开正文隐藏专属链接，限制链接协议且不加载远程图片", () => {
  const html = renderAnnouncementMarkdown([
    "[专属申报](https://example.test/claims/case-a/private-test-token)",
    "[异常链接](javascript:example)",
    "![附件截图](https://example.test/remote-image.png)",
  ].join("\n\n"));
  expect(html).not.toContain("private-test-token");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("<img");
  expect(html).toContain("附件截图");
});
