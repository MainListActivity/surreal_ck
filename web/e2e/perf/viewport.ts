import type { CDPSession } from "@playwright/test";

export function viewport(mobile: boolean) {
  return mobile
    ? { width: 390, height: 844, deviceScaleFactor: 2, mobile }
    : { width: 1480, height: 940, deviceScaleFactor: 1, mobile };
}

// CDP emulation belongs to the session. Detaching restores Playwright's
// default viewport, so capture and check the PNG before detaching.
export async function capture(cdp: CDPSession, mobile: boolean) {
  const { width, height, deviceScaleFactor } = viewport(mobile);
  const image = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.readUInt32BE(16) !== width * deviceScaleFactor
    || bytes.readUInt32BE(20) !== height * deviceScaleFactor) throw Error("viewport mismatch");
  return bytes;
}
