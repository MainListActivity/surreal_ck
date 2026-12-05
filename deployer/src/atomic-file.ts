import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

export async function atomicFile(path: string, data: string | Uint8Array) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
