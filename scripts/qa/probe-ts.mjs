import { chromium } from "playwright";
import fs from "node:fs";
const link = process.argv[2];
if (!link) { console.error("need link"); process.exit(2); }
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const page = await (await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] })).newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8000);
console.log("frames:", page.frames().map((f) => f.url().slice(0, 100)));
console.log("iframes-html:", await page.locator("iframe").evaluateAll((els) => els.map((e) => e.outerHTML.slice(0, 200))));
await browser.close();
