import { expect, test } from "bun:test";
import { hostedProviderEnabled, hostedProviderLink } from "./provider-links";

test("hosted links keep the same destinations; private or unavailable config has none", () => {
  const expected = {
    status: "https://status.maplayer.top/",
    trial: "https://www.maplayer.top/zh/trial/",
    earlyAccess: "https://www.maplayer.top/early-access/",
    pricing: "https://www.maplayer.top/pricing/",
  } as const;
  for (const name of Object.keys(expected) as Array<keyof typeof expected>) {
    expect(hostedProviderLink(name, "hosted")).toBe(expected[name]);
    expect(hostedProviderLink(name, "self-hosted")).toBeUndefined();
    expect(hostedProviderLink(name)).toBeUndefined();
  }
  expect(hostedProviderEnabled()).toBe(false);
  expect(hostedProviderEnabled("self-hosted")).toBe(false);
});
