import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9_000);
await page.screenshot({ path: "/tmp/vo-home.png" });
// 列出可见的按钮文本辅助定位
const texts = await page.evaluate(() => [...document.querySelectorAll("button, a")].map((b) => (b.textContent || "").trim()).filter((t) => t && t.length < 30).slice(0, 60));
console.log(JSON.stringify(texts));
await browser.close();
