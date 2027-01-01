const tag = "v0.1.5";
const releases = "https://github.com/MainListActivity/surreal_ck/releases";
export const desktopRelease = {
  version: tag,
  // GitHub Release API 的真实 published_at；显示时转换为访客设备时区。
  publishedAt: "2027-01-01T11:50:24Z",
  releaseUrl: `${releases}/tag/${tag}`,
  checksumsUrl: `${releases}/download/${tag}/SHA256SUMS.txt`,
} as const;
export const downloads = [
  { id: "macos", name: "macOS", detail: "Apple Silicon + Intel · DMG", asset: "Jiji-macos-universal.dmg", sizeBytes: 56224483, sha256: "034b8643c66bf4a0a44ba0c9d89bbec6761677743370b12eaa35c348ca114c0f" },
  { id: "windows", name: "Windows", detail: "x64 · EXE", asset: "Jiji-windows-x64.exe", sizeBytes: 68039168, sha256: "190fd4af58453afa950a1d7e409d78900ba74bb434786d6e66748e36069c072c" },
  { id: "linux", name: "Linux", detail: "x86_64 · GTK 4.14+ · tar.gz", asset: "Jiji-linux-x64.tar.gz", sizeBytes: 25788538, sha256: "33b9e7bc1fe93b2c3a66599974b33afbb1c10b50139fe4249bcdd0a16a120a5e" },
  { id: "android", name: "Android", detail: "arm64-v8a + x86_64 · APK", asset: "Jiji-android.apk", sizeBytes: 156244072, sha256: "53393eed278052d7f883344aec0f50bf21148384c2bae41c8e7926472148cc78" },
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

export function formatDesktopReleaseTime(value: string | null, locale: "en" | "zh",
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string | undefined {
  if (!value || !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    timeZone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "short",
  }).format(date) + ` (${timeZone})`;
}
