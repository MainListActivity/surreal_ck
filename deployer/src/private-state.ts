import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function readPrivateFile(path: string, maxBytes = 65_536): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const mode = stat.mode & 0o777;
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (mode !== 0o600 && mode !== 0o400) || stat.size > maxBytes) {
      throw new Error("文件必须是当前用户所有的受限普通文件。");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function syncPrivateDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function publishPrivateFile(path: string, value: string): Promise<void> {
  const directory = dirname(path);
  const staged = join(directory, `.identity-${randomUUID()}.tmp`);
  const file = await open(staged, "wx", 0o600);
  try {
    try {
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    // 只有一个进程能发布首份交接文件。重试只读本单已保存的凭据。
    await link(staged, path);
  } finally {
    await unlink(staged);
  }
  await syncPrivateDirectory(directory);
}
