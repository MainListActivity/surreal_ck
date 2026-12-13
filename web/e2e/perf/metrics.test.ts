import { expect, test } from "bun:test";
import { blocking, summarize } from "./metrics";
import { preview } from "./preview";

const samples = [5, 1, 6, 2, 7, 4, 3].map(lcp => ({ lcp, tbt: 0, ready: 100, js: 22, requests: 3, extra: "private" }));
test("nearest rank p75, median, no extra fields", () => {
  const result = summarize(samples, 8);
  expect(result).toMatchObject({ attempts: 8, lcp: { median: 4, p75: 6 }, tbt: { median: 0 } });
  expect(JSON.stringify(result)).not.toContain("private");
});
test("incomplete or corrupt measurements fail closed", () => {
  expect(() => summarize(samples.slice(1), 7)).toThrow();
  for (const js of [NaN, Infinity, -1, 0, 1.2]) expect(() => summarize(samples.map(s => ({ ...s, js })), 7)).toThrow();
});
test("only blocking time within the observation window", () => {
  expect(blocking([0, 115, 220].map(startTime => ({ startTime, duration: 100 })), 25, 280)).toBe(85);
});
test("preview keeps live assets and refuses unexpected markup", () => {
  const base = 'for (const file of ["assets/App-a.js"]) {';
  const build = 'const hints = ["assets/App-b.js"];\nconst screens = {"editor":"assets/EditorScreen-a.js","home":"assets/WorkspaceScreen-a.js"};\nfor (const file of hints) {';
  const next = preview(base, build, "assets/WorkspaceScreen-live.js", "assets/EditorScreen-live.js");
  expect(next).toContain("WorkspaceScreen-live.js");
  expect(next).toContain("App-a.js");
  expect(next).not.toContain("App-b.js");
  expect(() => preview("unknown", build, "bad", "bad")).toThrow();
});
