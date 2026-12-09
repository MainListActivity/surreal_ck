import { expect, test } from "bun:test";
import { checkLegalDocument } from "../scripts/legal-gate.mjs";
const meta = { version: "2026-12-03", effective: "December 3, 2026", sha256: "" };
const sample = '<article data-legal-document="terms"><p><small>Version 2026-12-03 · Effective December 3, 2026</small></p><p>See <a href="/privacy/">policy</a>.</p></article>';
test("法律门禁验证展示版本、有效日、正文与链接目标，不受外框影响", () => {
  const baseline = { ...meta, sha256: checkLegalDocument("terms", sample, meta).digest! };
  expect(checkLegalDocument("terms", "<nav>translated</nav>" + sample, baseline).problems).toEqual([]);
  for (const altered of ["", sample + sample, sample.replace("policy", "policies"), sample.replace("/privacy/", "/other/"), sample.replace("December", "November")]) {
    expect(checkLegalDocument("terms", altered, baseline).problems.length).toBeGreaterThan(0);
  }
  expect(checkLegalDocument("terms", sample, { ...baseline, version: "2026-02-31" }).problems).toContain("/legal/terms/：无效的版本日期");
  expect(checkLegalDocument("terms", sample, { ...baseline, effective: "February 31, 2026" }).problems).toContain("/legal/terms/：无效的生效日期");
});
