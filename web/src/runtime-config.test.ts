import { expect, test } from "bun:test";
import { readWebRuntimeConfig } from "./runtime-config";

const app = "https://app.example.test";
const config = {
  schemaVersion: 1, mode: "self-hosted", apiBaseUrl: "",
  surrealUrl: "wss://app.example.test/rpc",
  oidc: { issuer: "https://idp.example.test/t/installation", clientId: "public-browser", audience: "site-number", redirectUri: app + "/auth/callback" },
};
const source = { tagName: "SCRIPT", type: "application/json", textContent: JSON.stringify(config), hasAttribute: () => false };
const doc = (nodes: unknown[]) => ({ querySelectorAll: () => nodes }) as unknown as Pick<Document, "querySelectorAll">;

test("boot only reads one non-executing script element and has no fallback for invalid config", () => {
  expect(readWebRuntimeConfig(doc([source]), app)).toEqual(config);
  for (const elements of [
    [], [source, source], [{ ...source, type: "text/javascript" }],
    [{ ...source, hasAttribute: () => true }],
    [{ ...source, tagName: "DIV" }], [{ ...source, textContent: "null" }], [{ ...source, textContent: "not JSON" }],
    [{ ...source, textContent: " ".repeat(32769) }],
  ]) expect(readWebRuntimeConfig(doc(elements), app)).toBeUndefined();
  expect(readWebRuntimeConfig(doc([source]), "https://other.example.test")).toBeUndefined();
});
