import { expect, test } from "bun:test";
import { injectWebRuntimeConfig, validateWebRuntimeConfig, WEB_RUNTIME_CONFIG_PLACEHOLDER, WEB_RUNTIME_CONFIG_TAG } from "./web-runtime-config";

const app = "https://app.example.test";
const candidate = {
  schemaVersion: 1, mode: "self-hosted", apiBaseUrl: "",
  surrealUrl: "wss://app.example.test/rpc",
  oidc: { issuer: "https://idp.example.test/t/installation", clientId: "public-browser", audience: "installation-001", redirectUri: app + "/auth/callback" },
  meetingStreamOrigin: "wss://media.example.test", turnstileSiteKey: "public-widget-key",
};
const valid = { pageOrigin: app };

test("public configuration is explicit, normalizes nothing silently, and uses the registered same-origin callback", () => {
  expect(validateWebRuntimeConfig(candidate, valid)).toEqual(candidate);
  expect(() => validateWebRuntimeConfig(candidate, { pageOrigin: "https://other.example.test" })).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, apiBaseUrl: "https://other.example.test" }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, surrealUrl: "ws://app.example.test/rpc" }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, surrealUrl: "wss://account:example@app.example.test/rpc" }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, apiBaseUrl: "//other.example.test" }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, schemaVersion: 2 }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, oidc: { ...candidate.oidc, clientId: "fixture\u001fcontrol" } }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, oidc: { ...candidate.oidc, clientSecret: "test-placeholder" } }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, hosted: { appOrigin: app } }, valid)).toThrow("Invalid public");
  expect(() => validateWebRuntimeConfig({ ...candidate, meetingStreamOrigin: "ws://media.example.test" }, valid)).toThrow("Invalid public");
});

test("HTML renderer only replaces exactly one neutral data marker; user values remain inert and round trip", () => {
  const content = "<aside>文本&</aside></script>\u2028\u2029";
  const input = { ...candidate, oidc: { ...candidate.oidc, audience: content } };
  const html = injectWebRuntimeConfig(WEB_RUNTIME_CONFIG_PLACEHOLDER, input, valid);
  expect(html.startsWith(WEB_RUNTIME_CONFIG_TAG)).toBe(true);
  expect(html.match(/<\/script>/gu)).toHaveLength(1);
  expect(html).not.toContain("<aside>");
  expect(html).toContain("\\u003c");
  expect(html).toContain("\\u0026");
  expect(html).toContain("\\u2028");
  expect(JSON.parse(html.slice(WEB_RUNTIME_CONFIG_TAG.length, -"</script>".length))).toEqual(input);
  expect(() => injectWebRuntimeConfig("<main>no marker</main>", input, valid)).toThrow("Invalid public");
  expect(() => injectWebRuntimeConfig(WEB_RUNTIME_CONFIG_PLACEHOLDER.repeat(2), input, valid)).toThrow("Invalid public");
  expect(() => injectWebRuntimeConfig(html, input, valid)).toThrow("Invalid public");
});
