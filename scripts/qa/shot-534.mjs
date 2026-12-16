import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
for (const [lang, cookie] of [["zh", "mp_lang=zh"], ["en", "mp_lang=en"]]) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 1200 }, locale: lang === "zh" ? "zh-CN" : "en-US" });
  await ctx.addCookies([{ name: "mp_lang", value: lang, domain: "127.0.0.1", path: "/" }]);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e.stack || e).slice(0, 600)));
  page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 150)); });
  await page.goto("http://127.0.0.1:18799/e2e/quota-card.html", { waitUntil: "networkidle" });
  await page.waitForTimeout(4000);
  const text = await page.evaluate(() => document.body.innerText);
  const expect_text = lang === "zh" ? "无有效内容授权" : "No active content entitlement";
  console.log(lang, "card-visible:", text.includes(expect_text), "| errors:", errs.length ? errs.join(" | ") : "none");
  console.log(lang, "snippet:", text.replace(/\s+/g, " ").slice(0, 260));
  await page.screenshot({ path: `/home/ubuntu/qa-d45/534-card-${lang}.png`, fullPage: true });
  await ctx.close();
}
await browser.close();
