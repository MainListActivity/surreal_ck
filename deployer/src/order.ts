import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { addOrderKey, orderAgent } from "./agent";
import { assertSshPath, DeliveryError } from "./ssh";
import type { SshEndpoint, SshTarget } from "./ssh";

export async function orderKeyRevocationScript(): Promise<string> {
  return await Bun.file(new URL(import.meta.resolve("@surreal-ck/shared/delivery-ssh-key.sh"))).text()
    + '\nrevoke_order_key "$@"\n';
}

export type Order = Readonly<{
  target: SshTarget;
  publicKey: string;
  publicKeyBlob: string;
  revokedPath: string;
}>;

export function fileMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function privatePath(path: string, kind: "file" | "directory") {
  const info = await lstat(path);
  const typeCorrect = kind === "directory" ? info.isDirectory() : info.isFile();
  if (!typeCorrect || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new DeliveryError("订单状态须由当前用户独占访问，目录权限为 0700，文件权限为 0600。");
  }
}

export function parseEndpoint(host: unknown, user: unknown, port: unknown): SshEndpoint {
  const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
  if (typeof host !== "string" || host.length > 253
    || (!isIP(host) && !host.split(".").every((part) => validLabel.test(part)))) {
    throw new DeliveryError("SSH 主机须为 DNS 名称、IPv4 或 IPv6 地址。");
  }
  if (typeof user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/iu.test(user)) {
    throw new DeliveryError("SSH 用户名格式无效。");
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DeliveryError("SSH 端口须为 1 到 65535 的整数。");
  }
  return { host: host.toLowerCase(), user, port };
}

export function orderDirectory(base: string, orderId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(orderId)) throw new DeliveryError("订单 ID 格式无效。");
  const directory = resolve(base, orderId);
  assertSshPath(directory);
  return directory;
}

export async function loadOrder(base: string, orderId: string): Promise<Order> {
  const directory = orderDirectory(base, orderId);
  try {
    await privatePath(resolve(base), "directory");
    await privatePath(directory, "directory");
  } catch (error) {
    if (fileMissing(error)) throw new DeliveryError("找不到订单 SSH 配置，请先准备该订单的 SSH 密钥。");
    throw error;
  }
  const endpointPath = join(directory, "endpoint.json");
  const knownHostsPath = join(directory, "known_hosts");
  const publicKeyPath = join(directory, "id_ed25519.pub");
  await Promise.all([endpointPath, knownHostsPath, publicKeyPath].map((path) => privatePath(path, "file")));
  const raw: unknown = JSON.parse(await readFile(endpointPath, "utf8"));
  if (!raw || typeof raw !== "object" || !("host" in raw) || !("user" in raw) || !("port" in raw)
    || !("agentSocket" in raw) || typeof raw.agentSocket !== "string" || !isAbsolute(raw.agentSocket)) {
    throw new DeliveryError("订单 SSH 地址配置无效。");
  }
  const endpoint = parseEndpoint(raw.host, raw.user, raw.port);
  const key = (await readFile(publicKeyPath, "utf8")).trimEnd();
  const blob = /^ssh-ed25519 ([A-Za-z0-9+/]{68}) maplayer-order:[a-z0-9][a-z0-9_-]{0,63}$/iu.exec(key)?.[1];
  if (!blob || key !== `ssh-ed25519 ${blob} maplayer-order:${orderId}`) throw new DeliveryError("订单公钥格式无效。");
  return {
    target: { ...endpoint, agentSocket: raw.agentSocket, knownHostsPath, publicKeyPath },
    publicKey: key,
    publicKeyBlob: blob,
    revokedPath: join(directory, "revoked"),
  };
}

export async function isRevoked(order: Order): Promise<boolean> {
  try {
    await privatePath(order.revokedPath, "file");
    return true;
  } catch (error) {
    if (fileMissing(error)) return false;
    throw error;
  }
}

export async function prepareOrder(input: {
  base: string;
  id: string;
  endpoint: SshEndpoint;
  knownHostsPath: string;
}): Promise<Order> {
  const directory = orderDirectory(input.base, input.id);
  const base = resolve(input.base);
  await mkdir(base, { mode: 0o700, recursive: true });
  await privatePath(base, "directory");
  try {
    await lstat(directory);
    const order = await loadOrder(base, input.id);
    const { host, user, port } = order.target;
    if (host !== input.endpoint.host || user !== input.endpoint.user || port !== input.endpoint.port) {
      throw new DeliveryError("订单已绑定另一 SSH 目标。");
    }
    if (await isRevoked(order)) throw new DeliveryError("该订单公钥已吊销。");
    const present = Bun.spawnSync(["ssh-add", "-T", order.target.publicKeyPath], {
      env: { ...process.env, SSH_AUTH_SOCK: order.target.agentSocket }, stdout: "ignore", stderr: "ignore",
    });
    if (!present.success) throw new DeliveryError("该订单密钥已失效。请先由客户移除旧公钥，再使用新的交付单号。");
    return order;
  } catch (error) {
    if (!fileMissing(error)) throw error;
  }

  const agentSocket = await orderAgent();
  const pins = await lstat(input.knownHostsPath);
  if (!pins.isFile() || pins.size > 64 * 1024) throw new DeliveryError("请指定已核验的 SSH known_hosts 文件。");
  const staging = await mkdtemp(join(base, ".prepare-"));
  try {
    const knownHostsPath = join(staging, "known_hosts");
    await writeFile(knownHostsPath, await readFile(input.knownHostsPath), { mode: 0o600 });
    const { host, port } = input.endpoint;
    const hostPinName = port === 22 ? host : `[${host}]:${port}`;
    const pin = Bun.spawnSync(["ssh-keygen", "-F", hostPinName, "-f", knownHostsPath], { stdout: "ignore", stderr: "ignore" });
    if (!pin.success) throw new DeliveryError("known_hosts 缺少此 SSH 地址和端口的已核验主机公钥。");

    const publicKeyPath = join(staging, "id_ed25519.pub");
    await writeFile(join(staging, "endpoint.json"), JSON.stringify({ ...input.endpoint, agentSocket }), { mode: 0o600 });
    const publicKey = await addOrderKey(agentSocket, input.id);
    await writeFile(publicKeyPath, `${publicKey}\n`, { mode: 0o600 });
    try {
      await rename(staging, directory);
    } catch (error) {
      Bun.spawnSync(["ssh-add", "-d", publicKeyPath], { stdout: "ignore", stderr: "ignore" });
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return loadOrder(base, input.id);
}

export async function finishRevocation(order: Order): Promise<void> {
  // 只在远端确认后写入。远端连接关闭后仍可从此处继续本地的密钥清理。
  try {
    await writeFile(order.revokedPath, "", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (!(await isRevoked(order))) throw error;
  }
  await removeOrderIdentity(order);
}

export async function removeOrderIdentity(order: {
  target: Pick<SshTarget, "agentSocket" | "publicKeyPath">;
  publicKeyBlob: string;
}): Promise<void> {
  const env = { ...process.env, SSH_AUTH_SOCK: order.target.agentSocket };
  const remove = Bun.spawnSync(["ssh-add", "-d", order.target.publicKeyPath], { env, stdout: "ignore", stderr: "ignore" });
  if (remove.success) return;
  const remaining = Bun.spawnSync(["ssh-add", "-L"], { env, stderr: "ignore" });
  if (remaining.exitCode === 1 || (remaining.success && !remaining.stdout.toString().includes(order.publicKeyBlob))) return;
  try {
    await lstat(order.target.agentSocket);
  } catch (error) {
    if (fileMissing(error)) return;
    throw error;
  }
  throw new DeliveryError("请重试从原 ssh-agent 移除订单身份，或结束该 agent。");
}
