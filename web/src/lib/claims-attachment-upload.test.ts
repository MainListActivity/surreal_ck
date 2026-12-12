import { test, expect } from "bun:test";
import { claimUploadKey, confirmedClaimAttachment } from "./claims-attachment-upload";

const file = (contents = "fixture", name = "sample.txt", lastModified = 1) => new File([contents], name, { lastModified });
const key = (f = file(), slug = "case-a", invite = "synthetic-link", type = "contract") => claimUploadKey(slug, invite, type, f);

test("concurrent selection, reselection on reload and lost response use the exact same opaque key", async () => {
  const results = await Promise.all([key(), key(), key(file("fixture", "sample.txt", 17))]);
  expect(new Set(results).size).toBe(1);
  expect(results[0]).toMatch(/^[a-f0-9]{64}$/);
});

test("case, invitation, type, original name and bytes distinguish requests", async () => {
  const results = await Promise.all([key(), key(file("changed")), key(file("fixture", "second.txt")), key(file(), "case-b"),
    key(file(), "case-a", "other-link"), key(file(), "case-a", "synthetic-link", "other")]);
  expect(new Set(results).size).toBe(results.length);
});

test("only the canonical ready list confirms an ACK; missing, malformed and pending responses never do", () => {
  expect(confirmedClaimAttachment(null, [{ id: null }])).toBe(false);
  expect(confirmedClaimAttachment("", [{ id: "" }])).toBe(false);
  expect(confirmedClaimAttachment("a", [{ id: "b" }])).toBe(false);
  expect(confirmedClaimAttachment("a", [{ id: "a" }])).toBe(true);
});
