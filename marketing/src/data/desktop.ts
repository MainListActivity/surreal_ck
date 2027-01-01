const tag = "v0.1.5";
const releases = "https://github.com/MainListActivity/surreal_ck/releases";
export const desktopRelease = {
  version: tag,
  // 真正的 GitHub 发布时间尚未提供。发布后填写带时区的正式时刻，不使用打包时间。
  publishedAt: null as string | null,
  releaseUrl: `${releases}/tag/${tag}`,
} as const;
export const downloads = [
  { id: "macos", name: "macOS", detail: "Apple Silicon + Intel · DMG", asset: "Jiji-macos-universal.dmg", sizeBytes: 56148964, sha256: "b12ac1e5959c8b1bf6cc038f9d0d53f9a0389a5f41d641dc69e778a0e51717d7" },
  { id: "windows", name: "Windows", detail: "x64 · EXE", asset: "Jiji-windows-x64.exe", sizeBytes: 67902464, sha256: "acbd06b52c93b32120cdea38351f688918595c5d58ace32bc21fafffa907f1a0" },
  { id: "linux", name: "Linux", detail: "x86_64 · GTK 4.14+ · tar.gz", asset: "Jiji-linux-x64.tar.gz", sizeBytes: 25759803, sha256: "c33054681ef268f22d65d7cc1da9d5ee4948e8de00a6077300e888ccb7d743bc" },
  { id: "android", name: "Android", detail: "arm64-v8a + x86_64 · APK", asset: "Jiji-android.apk", sizeBytes: 155519080, sha256: "f381ad8e1ac35af94890fc721864912a64002a4e6f4ef4073ccf613ba77a282f" },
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
