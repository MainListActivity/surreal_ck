import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

const CDN_URL = "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz";
const CDN_INTEGRITY = "sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==";

test("xlsx 固定为 SheetJS 官方 CDN tarball，并由 lockfile 锁定完整性", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    dependencies: Record<string, string>;
  };
  expect(packageJson.dependencies.xlsx).toBe(CDN_URL);

  const lockfile = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
  expect(lockfile).toContain(`specifier: ${CDN_URL}`);
  expect(lockfile).toContain(`resolution: {integrity: ${CDN_INTEGRITY}, tarball: ${CDN_URL}}`);
  expect(existsSync(new URL("../../vendor/xlsx-0.20.3.tgz", import.meta.url))).toBe(false);
});
