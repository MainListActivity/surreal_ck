import { describe, expect, test } from "bun:test";
import { createProductFeedbackSender, formatFeedbackReceiptReply, isExplicitProductFeedback, loadRuntimeVersionShort, sanitizeFeedbackPageUrl } from "./product-feedback";

const origin = "https://l.maplayer.top";

describe("反馈页面脱敏", () => {
  test.each([
    ["/claims/my-secret-slug/secret-token-123?token=private#x", "/claims"],
    ["/announcements/private-id", "/announcements"],
    ["/claims%2Fprivate/token", "/claims"],
    ["/%63laims%252Fprivate/token", "/claims"],
    ["/w%2Fprivate%2Fcase", "/w/case"],
    ["/w%255Cprivate%255Cwb%255Cbook", "/w/wb"],
    ["/billing%2Facct123%2Fquota", "/billing/quota"],
    ["/billing/acct123/quota", "/billing/quota"],
    ["/billing/acct123/quota/", "/billing/quota"],
    ["/billing/acct123", "/billing"],
    ["/w/my-ws/wb/book123/sheet/sheet123", "/w/wb/sheet"],
    ["/w/my-ws/wb/book123", "/w/wb"],
    ["/w/my-ws/content/public123", "/w/content"],
    ["/w/my-ws/case", "/w/case"],
    ["/w/my-ws/home", "/w"],
    ["/w/my-ws", "/w"],
    ["/w/my-ws/unknown/private", "/w"],
    ["/meeting/roster", "/meeting/roster"],
    ["/meeting/guest", "/meeting/guest"],
    ["/auth/login", "/auth/login"],
    ["/discover", "/discover"],
    ["/form", "/form"],
    ["/form-success", "/form-success"],
    ["/trial/", "/trial/"],
    ["/", "/"],
    ["/other/0123456789abcdef/short", "/other/_/short"],
    ["other/%E0%A4%A", "/other/%25E0%25A4%25A"],
    ["//evil.example/../private", "/evil.example/_/private"],
  ])("%s → %s", (path, expected) => {
    const result = sanitizeFeedbackPageUrl(origin, path);
    expect(result).toBe(`${origin}${expected}`);
    expect(new URL(result).origin).toBe(origin);
    expect(result).not.toContain("my-secret-slug");
    expect(result).not.toContain("secret-token-123");
  });

  test("识别全部已知工作区页面", () => {
    for (const page of ["docs", "content", "templates", "dashboard", "office", "meeting", "case", "admin", "admin-console", "settings", "trash"]) {
      expect(sanitizeFeedbackPageUrl(origin, `/w/private/${page}`)).toBe(`${origin}/w/${page}`);
    }
  });
});

describe("产品反馈识别", () => {
  test.each(["提个建议：增加快捷键", " @吉吉客服 希望增加功能", "问题反馈：页面异常", "@客服 页面出错", "产品建议：更快", "功能建议：搜索", "意见反馈：不便", "提个意见", "提个需求", "给你们提个建议", "给系统提个建议", "反馈一个系统问题", "反馈一个产品问题", "反馈一个页面问题", "反馈一个bug", "反馈个BUG"])("识别 %s", (text) => {
    expect(isExplicitProductFeedback(text)).toBe(true);
  });
  test.each(["打开工作簿 X", "把第3行状态改为已确认", "提个建议之前先按状态汇总金额", "问题反馈：修改名称字段", "意见反馈：更新记录", "提个建议：删除记录", "问题反馈：创建图表", "产品建议：生成看板"])("排除 %s", (text) => {
    expect(isExplicitProductFeedback(text)).toBe(false);
  });
});

describe("反馈提交", () => {
  test.each(["self-hosted", undefined] as const)("不启用供应商反馈时不读取页面、不出站：%s", async (mode) => {
    let operations = 0;
    const sender = createProductFeedbackSender({
      getMode: () => mode,
      fetch: async () => { operations++; return Response.json({}, { status: 202 }); },
      getPage: () => { operations++; return "https://app-a.sck.test/"; },
      getVersion: async () => { operations++; return "fixture"; },
    });
    await expect(sender.submit({ text: "synthetic feedback" })).rejects.toThrow("此部署未开启产品反馈");
    expect(operations).toBe(0);
  });

  test("失败重试复用键，内容或页面变化以及成功后轮换键", async () => {
    const calls: Array<{ url: string; init: RequestInit; body: Record<string, string> }> = [];
    let status = 500;
    let page = `${origin}/w`;
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, string> });
      return Response.json(status === 202 ? { ok: true, result: { id: "123456789" } } : { error: { message: "服务出错" } }, { status });
    };
    const sender = createProductFeedbackSender({ getMode: () => "hosted", fetch: fetchImpl, endpoint: "https://example.test/", product: "demo", getPage: () => page, getVersion: async () => "abcdef" });
    await expect(sender.submit({ text: " 建议 ", contact: " 联系 " })).rejects.toThrow("服务出错");
    await expect(sender.submit({ text: "建议", contact: "联系" })).rejects.toThrow();
    expect(calls[0]!.body.requestKey).toBe(calls[1]!.body.requestKey);
    expect(calls[0]).toMatchObject({ url: "https://example.test/api/feedback/demo", init: { method: "POST", credentials: "omit", headers: { "content-type": "application/json" } }, body: { text: "建议", contact: "联系", page, version: "abcdef" } });
    await expect(sender.submit({ text: "新建议", contact: "联系" })).rejects.toThrow();
    expect(calls[2]!.body.requestKey).not.toBe(calls[1]!.body.requestKey);
    page = `${origin}/discover`;
    await expect(sender.submit({ text: "新建议", contact: "联系" })).rejects.toThrow();
    expect(calls[3]!.body.requestKey).not.toBe(calls[2]!.body.requestKey);
    status = 202;
    await expect(sender.submit({ text: "新建议", contact: "联系" })).resolves.toEqual({ id: "123456789" });
    expect(calls[4]!.body.requestKey).toBe(calls[3]!.body.requestKey);
    await sender.submit({ text: "新建议", contact: "联系" });
    expect(calls[5]!.body.requestKey).not.toBe(calls[4]!.body.requestKey);
    expect(formatFeedbackReceiptReply("123456789")).toContain("#12345678");
  });

  test("联系方式变化会更换失败草稿的幂等键", async () => {
    const keys: string[] = [];
    const sender = createProductFeedbackSender({
      getMode: () => "hosted",
      fetch: async (_url, init) => {
        keys.push((JSON.parse(String(init?.body)) as { requestKey: string }).requestKey);
        return Response.json({}, { status: 500 });
      },
      getPage: () => origin,
      getVersion: async () => "",
    });
    await expect(sender.submit({ text: "建议", contact: "one" })).rejects.toThrow();
    await expect(sender.submit({ text: "建议", contact: "two" })).rejects.toThrow();
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("限流、非 202、无效响应和输入校验", async () => {
    let response = Response.json({}, { status: 429 });
    const sender = createProductFeedbackSender({ getMode: () => "hosted", fetch: async () => response, getPage: () => origin, getVersion: async () => "" });
    await expect(sender.submit({ text: "x" })).rejects.toThrow("提交太频繁了，请稍后再试");
    response = Response.json({ error: { message: "具体错误" } }, { status: 400 });
    await expect(sender.submit({ text: "x" })).rejects.toThrow("具体错误");
    response = Response.json({ ok: true, result: { id: "1" } }, { status: 200 });
    await expect(sender.submit({ text: "x" })).rejects.toThrow("提交失败");
    await expect(sender.submit({ text: " " })).rejects.toThrow();
    await expect(sender.submit({ text: "x".repeat(6001) })).rejects.toThrow();
    await expect(sender.submit({ text: "x", contact: "x".repeat(201) })).rejects.toThrow();
  });

  test("版本读取失败后可重试，成功后缓存短 SHA", async () => {
    let attempts = 0;
    const fetchImpl: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("offline");
      if (attempts === 2) return Response.json({ sha: "not-a-sha" });
      return Response.json({ sha: "abcdef0123456789abcdef0123456789abcdef01" });
    };
    expect(await loadRuntimeVersionShort(fetchImpl)).toBe("");
    expect(await loadRuntimeVersionShort(fetchImpl)).toBe("");
    expect(await loadRuntimeVersionShort(fetchImpl)).toBe("abcdef012345");
    expect(await loadRuntimeVersionShort(fetchImpl)).toBe("abcdef012345");
    expect(attempts).toBe(3);
  });
});
