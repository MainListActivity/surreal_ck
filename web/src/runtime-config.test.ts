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


test("browser requires a recognized version and usable addresses without running the install schema", () => {
  const read = (value: unknown, origin = app) => readWebRuntimeConfig(doc([{ ...source, textContent: JSON.stringify(value) }]), origin);
  for (const invalid of [
    { ...config, schemaVersion: 2 },
    { ...config, apiBaseUrl: "//other.example.test" },
    { ...config, surrealUrl: "ws://app.example.test/rpc" },
    { ...config, oidc: { ...config.oidc, issuer: "http://idp.example.test" } },
    { ...config, oidc: { ...config.oidc, redirectUri: app + "/not-the-callback" } },
  ]) expect(read(invalid)).toBeUndefined();
  const local = "http://127.0.0.1:18817";
  const fixture = { ...config, apiBaseUrl: "/same-origin", surrealUrl: "ws://127.0.0.1:18818/rpc",
    oidc: { ...config.oidc, issuer: local + "/idp", redirectUri: local + "/auth/callback" } };
  expect(read(fixture, local)).toEqual(fixture);
});
