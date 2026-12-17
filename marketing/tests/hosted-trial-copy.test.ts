import { expect, test } from "bun:test";
import { bankruptcyPaths, trialPoints } from "../src/data/bankruptcy";
import { redirectFor } from "../src/edge/routing";
import { trialOffer } from "../src/i18n/trial";

const source = (file: string) => Bun.file(new URL("../src/" + file, import.meta.url)).text();

test("破产专题两种语言列出现售套餐，但法研内容不与套餐自动绑定", async () => {
  const english = await source("pages/bankruptcy-claims.astro");
  const chinese = await source("pages/zh/bankruptcy.astro");
  const zhOffer = trialPoints.map(point => point.description).join(" ");
  for (const copy of [english, zhOffer]) {
    expect(copy).toContain("Hosted Team");
    expect(copy).toContain("Hosted Business");
    expect(copy).not.toMatch(/\b(?:Plus|Max|Lawyer Pro)\b|API\/MCP|批量复制|bulk copying/u);
  }
  expect(english).toContain("does not automatically include a legal content license");
  expect(zhOffer).toContain("授权需单独确认，不随托管套餐自动开通");
  for (const [page, text] of [[english, "Contact us"], [chinese, "联系我们"]]) {
    expect(page).toContain(`data-open-jiji-support>${text}</button>`);
    expect(page).toContain("alternates={bankruptcyPaths}");
  }
  for (const locale of ["zh", "en"] as const) {
    expect(trialOffer[locale]).toContain("Hosted Team");
    expect(trialOffer[locale]).toContain(locale === "zh" ? "七日 Pro 试用" : "7-day Pro trial");
  }
  expect(redirectFor(bankruptcyPaths.en, "", true)).toBeNull();
  expect(redirectFor("/bankruptcy", "", true)).toEqual({ location: bankruptcyPaths.zh, status: 301 });
});
