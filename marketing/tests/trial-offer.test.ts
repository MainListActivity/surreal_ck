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
