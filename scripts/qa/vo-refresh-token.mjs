import fs from "node:fs";
import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
fs.writeFileSync("/tmp/g4-admin-token", token);
console.log("token-refreshed");
await browser.close();
