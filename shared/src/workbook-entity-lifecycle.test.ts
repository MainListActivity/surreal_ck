import { expect, test } from "bun:test";
import { isWorkbookWriteArchived, isWriteOutcomeUnconfirmed } from "./workbook-entity-lifecycle";

test("write refusal and unknown receipt remain separate stable categories", () => {
  expect(isWorkbookWriteArchived({ code: "workbook-write-archived" })).toBe(true);
  expect(isWorkbookWriteArchived(new Error("workbook-write-archived"))).toBe(true);
  expect(isWorkbookWriteArchived(new Error("another workbook:trash-read-only note"))).toBe(false);
  expect(isWriteOutcomeUnconfirmed({status:503})).toBe(true);
  expect(isWriteOutcomeUnconfirmed({kind:"Connection"})).toBe(true);
  expect(isWriteOutcomeUnconfirmed({status:409, code:"workbook-write-archived"})).toBe(false);
  expect(isWriteOutcomeUnconfirmed({status:422})).toBe(false);
});
