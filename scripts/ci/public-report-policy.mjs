// 公开报表只披露已达阈值的组；不发布总数或被抑制的小计。
export const MIN_PUBLIC_SAMPLES = 5;
export const DAY_MS = 86400000;
export const HOUR_MS = 3600000;
export function closedWindow(width, now = Date.now()) {
  const end = Math.floor(now / width) * width;
  return [end - width, end];
}
export function countBand(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid_result');
  return n < MIN_PUBLIC_SAMPLES ? null : n < 10 ? '5-9' : n < 25 ? '10-24' : n < 100 ? '25-99' : '100+';
}
