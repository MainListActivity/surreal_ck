import { expect, test } from "bun:test";
import { contactInitial, contactName, matchingContacts } from "./contacts";

const first = { id: "user:first", displayName: "同名成员", email: "first@example.invalid", isAdmin: true, pending: false };
const second = { id: "user:second", displayName: "同名成员", email: "second@example.invalid", isAdmin: false, pending: true };
const fallback = { ...second, id: "user:fallback", displayName: " ", email: "fallback@example.invalid" };

test("directory keeps duplicate names distinct and searches actual names or email", () => {
  const members = [first, second, fallback];
  expect(matchingContacts(members, " 同名成员 ")).toEqual([first, second]);
  expect(matchingContacts(members, " SECOND@EXAMPLE.INVALID ")).toEqual([second]);
  expect(matchingContacts(members, "")).toEqual(members);
  expect(matchingContacts(members, "none")).toEqual([]);
});

test("missing name uses the actual email rather than a synthetic identity", () => {
  expect(contactName(fallback)).toBe(fallback.email);
  expect(contactInitial(fallback)).toBe("F");
  expect(contactInitial(first)).toBe("同");
});
