import { chromium } from "playwright";
import fs from "node:fs";
const creds = JSON.parse(fs.readFileSync("/home/ubuntu/qa-d45/ghost-prod/creds.json", "utf8"));
const password = "GhostTest-" + Math.random().toString(36).slice(2, 12) + "!";
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
await page.goto(creds.activationUrl, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const deadline = Date.now() + 60000;
let done = false;
while (!done && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const pw = frame.locator('input[type="password"]').first();
    if ((await pw.count()) > 0) {
      await pw.fill(password);
      const confirm = frame.locator('input[type="password"]').nth(1);
      if ((await confirm.count()) > 0) await confirm.fill(password);
      await frame.locator('button[type="submit"]').first().click();
      done = true; break;
    }
  }
  if (!done) await page.waitForTimeout(800);
}
await page.waitForTimeout(5000);
fs.writeFileSync("/home/ubuntu/qa-d45/ghost-prod/password", password);
console.log("activated:", done, "url-now:", page.url().slice(0, 60));
await page.screenshot({ path: "/home/ubuntu/qa-d45/ghost-prod/activate.png" });
await browser.close();
