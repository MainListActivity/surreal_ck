export function downloadFile(file: Blob, filename: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.replace(/[\\/:*?"<>|\r\n]/g, "_");
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
