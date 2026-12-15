/** Only display names use this helper. IDs and original attachment paths are never taken from labels. */
export function archiveLabel(value: string, byteLimit: number): string {
  const clean = value.normalize("NFC").replace(/[^\p{L}\p{N} ._·-]+/gu, "_").replace(/^[ ._-]+/u, "");
  const encoder = new TextEncoder();
  let label = "";
  for (const char of clean) {
    const size = encoder.encode(char).length;
    if (size > byteLimit) break;
    label += char;
    byteLimit -= size;
  }
  label = label.replace(/[ ._-]+$/u, "");
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(label) ? "" : label;
}
