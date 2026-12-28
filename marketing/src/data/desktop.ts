// Desktop messaging and Android sign-in verified with the published artifacts.
// Keep release notes on the current workspace release until the next one ships.
const tag = "v0.1.3";
const releases = "https://github.com/MainListActivity/surreal_ck/releases";
export const desktopRelease = {
  releaseUrl: `${releases}/tag/${tag}`,
  checksumUrl: `${releases}/download/${tag}/SHA256SUMS.txt`,
} as const;
export const downloads = [
  { id: "macos", name: "macOS", detail: "Apple Silicon + Intel · DMG", asset: "Jiji-macos-universal.dmg" },
  { id: "windows", name: "Windows", detail: "x64 · EXE", asset: "Jiji-windows-x64.exe" },
  { id: "linux", name: "Linux", detail: "x86_64 · GTK 4.14+ · tar.gz", asset: "Jiji-linux-x64.tar.gz" },
  { id: "android", name: "Android", detail: "arm64-v8a + x86_64 · APK", asset: "Jiji-android.apk" },
] as const;
type Download = (typeof downloads)[number];
const approved: ReadonlySet<Download["id"]> = new Set(["macos", "windows", "linux", "android"]);

export function assetUrl(item: Download): string | undefined {
  if (!approved.has(item.id)) return;
  return `${releases}/download/${tag}/${item.asset}`;
}

export function isAppleMobile(ua: string, touchPoints: number, platform: string): boolean {
  if (/Android|Windows|CrOS/i.test(ua)) return false;
  return /iPhone|iPod|iPad/i.test(ua + " " + platform) ||
    (touchPoints > 1 && /Macintosh|Mac OS X|MacIntel/i.test(ua + " " + platform));
}

export function detectDownload(ua: string, touchPoints: number, platform: string) {
  // iPadOS can identify as a desktop Mac. Android also reports Linux.
  if (isAppleMobile(ua, touchPoints, platform) || /CrOS|Windows Phone/i.test(ua)) return;
  if (/Android/i.test(ua)) return /armv7|i686/i.test(ua) ? undefined : "android";
  if (/Macintosh|Mac OS X/i.test(ua))
    return "macos";
  if (/Windows NT/i.test(ua) && /Win64|x64|WOW64/i.test(ua)) return "windows";
  if (/Linux/i.test(ua) && /x86_64|amd64/i.test(ua + " " + platform)) return "linux";
}
