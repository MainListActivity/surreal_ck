import { expect, test } from "bun:test";
import { createW5IdpReceiptAdapter, WORKSPACE_SCOPE_RECEIPT_V1 } from "./w5-idp-receipt-adapter";

const config = {
  issuer: "https://o.example.test/t/ck", legacyScope: "https://o.example.test/t/ck/scope",
  clientId: "synthetic", clientSecret: "synthetic", timeoutMs: 1000,
};
const input = {
  subjectToken: "local-synthetic", idpOperationId: `${Date.now()}.${crypto.randomUUID()}`,
  proof: "A".repeat(43), recoverOnly: false, scope: { db: "ws_fixture", ac: "participant" as const },
};
const ready = { mode: "enabled", bindingsReady: true, protocol: WORKSPACE_SCOPE_RECEIPT_V1 };
const ticket = { access_token: "local-synthetic-ticket", token_type: "Bearer", expires_in: 17 };
const responseHeaders = {
  "x-workspace-scope-receipt-protocol": WORKSPACE_SCOPE_RECEIPT_V1,
  "x-workspace-scope-receipt-recovery": "primary-read-only/v1",
};
function transport(handler: (url: URL, init: RequestInit) => Response) {
  const lines: Array<{ url: string; init: RequestInit }> = [];
  const stub = (async (url: URL, init: RequestInit) => {
    lines.push({ url: url.href, init });
    return handler(url, init);
  }) as typeof fetch;
  return { stub, lines };
}
test("checks uncached public readiness before starting; no client credential on the status URL", async () => {
  for (const [value, expected] of [[ready, true], [{ ...ready, mode: "prepared" }, false],
    [{ ...ready, mode: "off" }, false], [{ ...ready, bindingsReady: false }, false],
    [{ ...ready, protocol: "legacy" }, false]] as const) {
    const t = transport(() => Response.json(value, { headers: responseHeaders }));
    expect(await createW5IdpReceiptAdapter(config, t.stub).ready()).toBe(expected);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]?.url).toBe(config.issuer + "/scope-receipt/status");
    expect(t.lines[0]?.init.cache).toBe("no-store");
    expect(t.lines[0]?.init.redirect).toBe("manual");
    expect(new Headers(t.lines[0]?.init.headers).has("authorization")).toBe(false);
  }
  const legacy = transport(() => Response.json(ready));
  expect(await createW5IdpReceiptAdapter(config, legacy.stub).ready()).toBeFalse();
});
test("emits exact v1 operation envelope and refuses all old-path fallback", async () => {
  const t = transport(() => Response.json(ticket, { headers: responseHeaders }));
  expect(await createW5IdpReceiptAdapter(config, t.stub).exchange(input)).toEqual({
    kind: "issued", accessToken: ticket.access_token, expiresIn: ticket.expires_in,
  });
  expect(t.lines).toHaveLength(1);
  expect(t.lines[0]?.url).toBe(config.issuer + "/scope-receipt");
  expect(t.lines[0]?.init.redirect).toBe("manual");
  expect(JSON.parse(t.lines[0]?.init.body as string)).toEqual({
    subject_token: input.subjectToken, operation_id: input.idpOperationId, proof: input.proof,
    claims: { db: "ws_fixture", ac: "participant", RL: ["Editor"] },
  });

  const replay = transport(() => Response.json(ticket, { headers: responseHeaders }));
  expect((await createW5IdpReceiptAdapter(config, replay.stub).exchange({ ...input, recoverOnly: true })).kind).toBe("issued");
  expect(JSON.parse(replay.lines[0]?.init.body as string)).toMatchObject({ recover_only: true, operation_id: input.idpOperationId });

  for (const bad of [
    new Response(null, { status: 404 }),
    new Response(null, { status: 302, headers: { Location: config.legacyScope } }),
    new Response(null, { status: 503 }),
    Response.json(ticket), // stale old handler success must not be consumed
    Response.json(ticket, { headers: { "x-workspace-scope-receipt-protocol": WORKSPACE_SCOPE_RECEIPT_V1 } }),
    Response.json({ ...ticket, refresh_token: "synthetic-unexpected" }, { headers: responseHeaders }),
  ]) {
    const once = transport(() => bad);
    expect((await createW5IdpReceiptAdapter(config, once.stub).exchange(input)).kind).not.toBe("issued");
    expect(once.lines.map(x => x.url)).toEqual([config.issuer + "/scope-receipt"]);
  }
});
test("wrong origins, tenants or database are never contacted", async () => {
  const t = transport(() => Response.json(ticket, { headers: responseHeaders }));
  for (const cfg of [
    { ...config, legacyScope: "https://else.example.test/t/ck/scope" },
    { ...config, issuer: "https://o.example.test/t/company", legacyScope: "https://o.example.test/t/company/scope" },
    { ...config, issuer: "http://o.example.test/t/ck", legacyScope: "http://o.example.test/t/ck/scope" },
  ]) {
    const e = createW5IdpReceiptAdapter(cfg, t.stub);
    expect(await e.ready()).toBe(false);
    expect((await e.exchange(input)).kind).toBe("refused");
  }
  expect((await createW5IdpReceiptAdapter(config, t.stub).exchange({ ...input, scope: { ac: "admin", db: "_system" } })).kind).toBe("refused");
  expect(t.lines).toHaveLength(0);
});
