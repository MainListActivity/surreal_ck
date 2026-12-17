import { expect, test } from "bun:test";
import { helpTopics } from "../src/i18n/help";
import { trialOffer } from "../src/i18n/trial";

const source = (path: string) => Bun.file(new URL("../src/" + path, import.meta.url)).text();

test("both languages use the approved Pro trial, separate from hosted subscriptions", async () => {
  expect(trialOffer.en).toContain("7-day Pro trial");
  expect(trialOffer.zh).toContain("七日 Pro 试用");
  const form = await source("components/TrialForm.astro");
  for (const locale of ["zh", "en"] as const) {
    const pricing = await source(`pages/${locale === "zh" ? "zh/" : ""}pricing/index.astro`);
    expect(pricing).toContain(`{trialOffer.${locale}}`);
    expect(pricing).not.toMatch(/14[- ]day(?: free)? trial|14 天试用/iu);
    expect(form).toContain(`trialOffer.${locale}`);
    const intro = helpTopics.find(topic => topic.id === "getting-started");
    expect(intro?.articles[0]?.body[locale]).toContain(trialOffer[locale]);
  }
});

test("help distinguishes a private invitation handoff from delivery, and workspace archives from CSV", () => {
  const topic = (id: string, locale: "en" | "zh") =>
    helpTopics.find(item => item.id === id)?.articles.map(item => item.body[locale]).join(" ");
  expect(topic("getting-started", "en")).toContain("share it privately");
  expect(topic("getting-started", "zh")).toContain("私下发给受邀人本人");
  for (const locale of ["zh", "en"] as const) {
    const article = topic("export-and-leave", locale);
    expect(article).toContain("CSV");
    expect(article).toContain("TAR");
    expect(article).toContain(locale === "zh" ? "工作区管理员" : "workspace administrator");
  }
});

test("the portal instructions use the billing screen's localized button labels", () => {
  const instructions = helpTopics.find(topic => topic.id === "hosted-billing")?.articles[1]?.body;
  // WorkspaceBillingDetails.svelte renders manageSubscription and receipts.
  expect(instructions?.en).toContain("Manage subscription");
  expect(instructions?.en).toContain("View receipts in customer portal");
  expect(instructions?.zh).toContain("管理订阅");
  expect(instructions?.zh).toContain("在客户门户查看收据");
});

test("the static claim page is not proof of a completed payment", async () => {
  const page = await source("components/DirectPurchaseSuccess.astro");
  expect(page).not.toMatch(/Payment received|已收到付款/iu);
  expect(page).toContain("本页不确认付款状态");
  expect(page).toContain("This page does not confirm payment");
  expect(page).toContain("Paddle 收据");
  expect(page).toContain("Paddle receipt");
});
