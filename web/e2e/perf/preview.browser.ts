import { chromium } from "@playwright/test";
import { deepStrictEqual } from "node:assert";
import { earlyScreens } from "./preview";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ body: "" }));
  const screen = '<link rel="modulepreload" href="/assets/EditorScreen-demo.js">';
  const css = '<link rel="stylesheet" href="/assets/main-demo.css">';
  await page.setContent('<head><base href="https://fixture.invalid/">' + css + screen + css + '</head>');
  deepStrictEqual(await page.evaluate(earlyScreens), []);
  await page.setContent('<head><base href="https://fixture.invalid/">' + screen + css + '</head>');
  deepStrictEqual(await page.evaluate(earlyScreens), ["EditorScreen"]);
} finally {
  await browser.close();
}
