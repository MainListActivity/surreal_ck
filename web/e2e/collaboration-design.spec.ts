import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

// Only the committed synthetic development design is used. No simulated
// business APIs, remote data, credentials, or DOM injection for screenshots.
const root = fileURLToPath(new URL("../test-results/collaboration-design-reference/reference/", import.meta.url));
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const designTree = execFileSync("git", ["rev-parse", "HEAD:web/src/collaboration"], { encoding: "utf8" }).trim();

async function capture(page: Page, info: TestInfo, scene: string, note?: string) {
  await expect(page.locator(".client")).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.querySelectorAll<HTMLImageElement>(".client img"))
      .filter(img => img.getClientRects().length > 0).map(img => img.decode()));
  });
  const viewport = page.viewportSize()!;
  const deviceScaleFactor = await page.evaluate(() => window.devicePixelRatio);
  expect(deviceScaleFactor).toBe(1);
  const filePath = join(root, info.project.name);
  await mkdir(filePath, { recursive: true });
  const png = await page.screenshot({ animations: "disabled", scale: "css", fullPage: false });
  await writeFile(join(filePath, scene + ".png"), png);
  const detail = {
    scene, note: note ?? "Committed synthetic design, not production data",
    viewport, deviceScaleFactor, sourceCommit, designTree,
    browserVersion: page.context().browser()?.version(),
    pageText: await page.locator(".client").innerText(),
    online: await page.evaluate(() => navigator.onLine),
    bytes: png.length, sha256: createHash("sha256").update(png).digest("hex"),
  };
  await writeFile(join(filePath, scene + ".json"), JSON.stringify(detail, null, 2) + "\n");
  console.log("COLLAB_REFERENCE " + JSON.stringify({ scene, viewport, bytes: png.length, sha256: detail.sha256 }));
}

async function nav(page: Page, name: string) {
  await page.locator(".client nav").getByRole("button", { name, exact: true }).click();
}
async function group(page: Page) {
  await page.locator(".session").filter({ hasText: "产品设计组" }).click();
  await expect(page.locator(".chathead h2")).toHaveText("产品设计组");
}
async function dialog(page: Page, label: string) {
  await expect(page.getByRole("dialog", { name: label, exact: true })).toBeVisible();
}
async function settings(page: Page) {
  await page.locator("nav button[title='设置']").click();
  await dialog(page, "设置");
}
async function prejoin(page: Page) {
  await nav(page, "会议");
  await page.getByRole("button", { name: "发起会议", exact: true }).click();
  await dialog(page, "会前检查");
}
async function newChat(page: Page) {
  await page.locator(".sessions button[title='新建会话']").click();
  await dialog(page, "新建会话");
}
async function emptyChat(page: Page) {
  await newChat(page);
  await page.getByRole("dialog", { name: "新建会话", exact: true }).getByRole("button", { name: "沈言", exact: true }).click();
  await expect(page.locator(".chathead h2")).toHaveText("沈言");
  await expect(page.getByText("和沈言打个招呼吧", { exact: true })).toBeVisible();
}
async function panel(page: Page, label: "会话详情" | "查找聊天记录") {
  await page.locator(`.chathead button[title='${label}']`).click();
  await expect(page.locator(".panel h3")).toHaveText(label);
}
async function ask(page: Page) {
  await group(page);
  await page.getByRole("button", { name: "问问吉吉", exact: true }).click();
  await dialog(page, "问问吉吉");
}

const blockedRequests = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!);
  expect(origin.hostname).toBe("127.0.0.1");
  const unexpected: string[] = [];
  blockedRequests.set(page, unexpected);
  await page.context().route("**/*", route => {
    const target = new URL(route.request().url());
    if (target.protocol === "data:" || target.protocol === "blob:" || target.protocol === "chrome-extension:") {
      return route.continue();
    }
    if (target.origin !== origin.origin || /^\/(?:api|auth)(?:\/|$)/u.test(target.pathname)) {
      unexpected.push("non-design request");
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/collaboration", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveTitle("吉吉 · 团队协作");
  await expect(page.locator(".client")).toBeVisible();
  await expect(page.locator(".sessions")).toBeVisible();
  await expect(page.locator(".session")).toHaveCount(10);
  expect(unexpected).toEqual([]);
});

test.afterEach(({ page }) => {
  expect(blockedRequests.get(page) ?? []).toEqual([]);
});

type Scene = { id: string; steps: (page: Page, info: TestInfo) => Promise<void> };
const scenes: Scene[] = [
  { id: "W01-message", steps: async page => {
    await group(page); await expect(page.locator(".history article")).toHaveCount(3);
  } },
  { id: "W02-meeting", steps: async page => {
    await nav(page, "会议"); await expect(page.getByRole("heading", { name: "快速会议" })).toBeVisible();
  } },
  { id: "W03-contacts", steps: async page => {
    await nav(page, "通讯录"); await expect(page.locator(".page .entry")).toHaveCount(9);
  } },
  { id: "W04-files", steps: async page => {
    await nav(page, "文件"); await expect(page.locator(".page .filecard")).toHaveCount(2);
  } },
  { id: "P01-details", steps: async page => { await group(page); await panel(page, "会话详情"); } },
  { id: "P02-conversation-files", steps: async page => {
    await group(page); await panel(page, "会话详情");
    await page.locator(".panel").getByRole("button", { name: "会话文件", exact: true }).click();
    await expect(page.locator(".panel .filecard")).toHaveCount(2);
  } },
  { id: "P03-history-search", steps: async page => {
    await group(page); await panel(page, "查找聊天记录");
    await page.locator(".panel input").fill("新版");
    await expect(page.locator(".panel .result")).toHaveCount(1);
  } },
  { id: "D01-announcement", steps: async page => {
    await group(page); await page.locator(".notice").click(); await dialog(page, "群公告");
  } },
  { id: "D02-file-preview", steps: async page => {
    await group(page); await page.locator(".history .art").click(); await dialog(page, "文件预览");
    await expect(page.locator(".modal img.large")).toBeVisible();
  } },
  { id: "D03-settings", steps: async page => { await settings(page); } },
  { id: "D04-about", steps: async page => {
    await settings(page); await page.getByRole("button", { name: "关于吉吉协作", exact: true }).click(); await dialog(page, "关于吉吉协作");
  } },
  { id: "D05-diagnostics", steps: async page => {
    await settings(page); await page.getByRole("button", { name: "关于吉吉协作", exact: true }).click();
    await page.getByRole("button", { name: "开发者诊断", exact: true }).click();
    await dialog(page, "开发者诊断");
    await expect(page.locator(".modal")).toContainText("未连接原生传输服务");
  } },
  { id: "D06-member-profile", steps: async page => {
    await nav(page, "通讯录"); await page.locator(".page .entry").filter({ hasText: "林小满" }).click();
    await dialog(page, "成员资料"); await expect(page.locator(".profile h2")).toHaveText("林小满");
  } },
  { id: "D07-new-chat", steps: async page => { await newChat(page); } },
  { id: "D08-prejoin", steps: async page => { await prejoin(page); } },
  { id: "D09-meeting-preview", steps: async page => {
    await prejoin(page); await page.getByRole("button", { name: "进入预览", exact: true }).click(); await dialog(page, "会议预览");
  } },
  { id: "D10-ask", steps: async page => { await ask(page); } },
  { id: "M01-emoji", steps: async page => {
    await group(page); await page.locator(".tools button[title='表情']").click();
    await expect(page.locator(".popup .faces button")).toHaveCount(6);
  } },
  { id: "M02-mention", steps: async page => {
    await group(page); await page.locator(".tools button[title='提及成员']").click();
    await expect(page.locator(".popup button")).toHaveCount(7);
  } },
  { id: "M03-send-mode", steps: async page => {
    await group(page); await page.locator(".tools button[title='发送快捷键']").click();
    await expect(page.locator(".popup button")).toHaveCount(2);
  } },
  { id: "W01-conversation-list", steps: async page => {
    await expect(page.locator(".session")).toHaveCount(10);
  } },
  { id: "W01-search-empty", steps: async page => {
    await page.locator(".sessions input").fill("不存在的示例会话");
    await expect(page.getByText("未找到相关消息", { exact: true })).toBeVisible();
  } },
  { id: "W01-new-empty-chat", steps: async page => { await emptyChat(page); } },
  { id: "W01-draft", steps: async page => {
    await group(page); await page.locator(".composer textarea").fill("示例草稿，尚未发送");
    await expect(page.locator(".composer textarea")).toHaveValue("示例草稿，尚未发送");
  } },
  { id: "W01-unread-empty", steps: async page => {
    await page.locator(".filters").getByRole("button", { name: "未读", exact: true }).click();
    for (let remaining = await page.locator(".session").count(); remaining > 0; remaining--) {
      await page.locator(".session").first().click();
      const back = page.locator(".chathead button.back");
      if (await back.isVisible()) await back.click();
      await expect(page.locator(".session")).toHaveCount(remaining - 1);
    }
    await expect(page.getByText("没有更多会话", { exact: true })).toBeVisible();
  } },
  { id: "W02-invalid-code", steps: async page => {
    await nav(page, "会议"); await page.locator(".page .join input").fill("123");
    await expect(page.getByRole("button", { name: "加入", exact: true })).toBeDisabled();
  } },
  { id: "W03-search-empty", steps: async page => {
    await nav(page, "通讯录"); await page.locator(".page input").fill("不存在的示例成员");
    await expect(page.getByText("没有匹配的成员", { exact: true })).toBeVisible();
  } },
  { id: "W04-search-empty", steps: async page => {
    await nav(page, "文件"); await page.locator(".page input").fill("不存在的示例文件");
    await expect(page.getByText("没有相关文件", { exact: true })).toBeVisible();
  } },
  { id: "P01-muted-pinned", steps: async page => {
    await group(page); await panel(page, "会话详情");
    await page.locator(".panel").getByRole("button", { name: "消息免打扰", exact: true }).click();
    await expect(page.locator(".panel .entry i.on")).toHaveCount(2);
  } },
  { id: "P02-empty-files", steps: async page => {
    await emptyChat(page); await panel(page, "会话详情");
    await page.locator(".panel").getByRole("button", { name: "会话文件", exact: true }).click();
    await expect(page.getByText("暂无文件", { exact: true })).toBeVisible();
  } },
  { id: "P03-search-empty", steps: async page => {
    await group(page); await panel(page, "查找聊天记录");
    await page.locator(".panel input").fill("不存在的示例历史");
    await expect(page.locator(".panel .result")).toHaveCount(0);
  } },
  { id: "D02-pdf-preview", steps: async page => {
    await group(page); await page.locator(".history .filemain").click(); await dialog(page, "文件预览");
    await expect(page.locator(".modal object[type='application/pdf']")).toHaveCount(1);
    // Actual Chromium PDF rendering may differ from the image preview; preserve what it shows.
    await expect(page.locator(".modal a[download]")).toBeVisible();
  } },
  { id: "D03-compact-list", steps: async page => {
    await settings(page); await page.getByRole("button", { name: "紧凑会话列表", exact: true }).click();
    await expect(page.locator(".client")).toHaveClass(/compact/u);
    await page.locator(".modal button[title='关闭']").click();
    await expect(page.locator(".sessions")).toBeVisible();
  } },
  { id: "D06-self-profile", steps: async page => {
    await nav(page, "通讯录"); await page.locator(".page .entry").filter({ hasText: "陆远" }).click();
    await dialog(page, "成员资料"); await expect(page.getByRole("button", { name: "个人设置", exact: true })).toBeVisible();
  } },
  { id: "D07-search-empty", steps: async page => {
    await newChat(page); await page.locator(".modal input").fill("不存在的示例成员");
    await expect(page.locator(".modal .entry")).toHaveCount(0);
  } },
  { id: "D08-toggled-devices", steps: async page => {
    await prejoin(page); await page.getByRole("button", { name: "解除静音", exact: true }).click();
    await page.getByRole("button", { name: "关闭视频", exact: true }).click();
    await expect(page.locator(".stage")).toContainText("摄像头已关");
  } },
  { id: "D10-summary", steps: async page => {
    await ask(page); await page.getByRole("button", { name: "回顾最近的消息", exact: true }).click();
    await expect(page.locator(".modal .answer")).toContainText("新版的品牌主视觉");
  } },
  { id: "D10-todo", steps: async page => {
    await ask(page); await page.getByRole("button", { name: "提取评审待办", exact: true }).click();
    await expect(page.locator(".modal .answer")).toContainText("新版设计评审");
  } },
  { id: "D10-reply", steps: async page => {
    await ask(page); await page.getByRole("button", { name: "帮我起草回复", exact: true }).click();
    await expect(page.locator(".modal .answer")).toContainText("整理给你");
  } },
];

for (const scene of scenes) {
  test(scene.id, async ({ page }, info) => {
    await scene.steps(page, info);
    await capture(page, info, scene.id, scene.id === "D02-pdf-preview"
      ? "Actual Chromium PDF object display; no claim of PDF rendering if this browser shows the fallback."
      : undefined);
  });
}

test("offline observation (no designed disconnect state)", async ({ page, context }, info) => {
  await group(page);
  await page.evaluate(async () => {
    await Promise.all(Array.from(document.querySelectorAll<HTMLImageElement>(".client img")).map(img => img.decode()));
  });
  try {
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await expect(page.locator(".chathead h2")).toHaveText("产品设计组");
    await capture(page, info, "offline-observation-not-designed-error-state",
      "Network is offline after all demo assets loaded; this local preview has no designed disconnection/error UI and proves no transport capability.");
  } finally {
    await context.setOffline(false);
  }
});
