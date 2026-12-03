import { describe, expect, test } from "bun:test";
import { safeFeedbackPage } from "../src/scripts/feedback-page";

describe("营销站反馈页面路径脱敏", () => {
  const origin = "https://www.maplayer.top";

  test("隐藏链接令牌和工作区标识", () => {
    expect(safeFeedbackPage(origin, "/claims/private-slug/secret-token-123")).toBe(`${origin}/claims`);
    expect(safeFeedbackPage(origin, "/announcements/private-token")).toBe(`${origin}/announcements`);
    expect(safeFeedbackPage(origin, "/billing/acct123/quota")).toBe(`${origin}/billing/quota`);
    expect(safeFeedbackPage(origin, "/w/private/wb/book/sheet/sheet-id")).toBe(`${origin}/w/wb/sheet`);
    expect(safeFeedbackPage(origin, "/w/private/content/id")).toBe(`${origin}/w/content`);
    expect(safeFeedbackPage(origin, "/w/private/case")).toBe(`${origin}/w/case`);
    expect(safeFeedbackPage(origin, "/w/private/unknown")).toBe(`${origin}/w`);
    expect(safeFeedbackPage(origin, "/%63laims/private/token")).toBe(`${origin}/claims`);
    expect(safeFeedbackPage(origin, "/%61nnouncements/private")).toBe(`${origin}/announcements`);
    expect(safeFeedbackPage(origin, "/%77/private/case")).toBe(`${origin}/w/case`);
    expect(safeFeedbackPage(origin, "/claims%2Fprivate%2Fsecret")).toBe(`${origin}/claims`);
    expect(safeFeedbackPage(origin, "/claims%252Fsecret/token")).toBe(`${origin}/claims`);
    expect(safeFeedbackPage(origin, "/%2577%252Fprivate%252Fcase")).toBe(`${origin}/w/case`);
    expect(safeFeedbackPage(origin, "/%2561nnouncements/private/token")).toBe(`${origin}/announcements`);
    expect(safeFeedbackPage(origin, `/claims%${"25".repeat(21)}2Fsecret/token`)).toBe(`${origin}/`);
  });

  test("保留安全路径，遮盖未知的长路径段", () => {
    expect(safeFeedbackPage(origin, "/trial/")).toBe(`${origin}/trial/`);
    expect(safeFeedbackPage(origin, "/unknown/abcdefghijklmnop")).toBe(`${origin}/unknown/_`);
    expect(safeFeedbackPage(origin, "/unknown/%invalid")).toBe(`${origin}/unknown/%25invalid`);
  });
});
