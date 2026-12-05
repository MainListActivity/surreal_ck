import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finishRevocation, isRevoked, loadOrder, orderKeyRevocationScript, parseEndpoint, prepareOrder } from "./order";

test("SSH 目标只接受确定的地址、用户名与端口", () => {
  expect(parseEndpoint("2001:db8::1", "ubuntu", 22).host).toBe("2001:db8::1");
  expect(() => parseEndpoint("-oProxyCommand=anything", "ubuntu", 22)).toThrow("SSH 主机");
  expect(() => parseEndpoint("customer.example", "root;bash", 22)).toThrow("SSH 用户名");
  expect(() => parseEndpoint("customer.example", "ubuntu", 65536)).toThrow("SSH 端口");
});

test("通过真实 OpenSSH agent 准备每单公钥、重用并吊销，私钥不落盘", async () => {
  const folder = await mkdtemp("/tmp/sck-order-");
  const socket = join(folder, "agent");
  const agent = Bun.spawn(["ssh-agent", "-D", "-a", socket], { stdout: "ignore", stderr: "ignore" });
  const initialSocket = process.env.SSH_AUTH_SOCK;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await lstat(socket).then((file) => file.isSocket(), () => false)) break;
      await Bun.sleep(10);
    }
    process.env.SSH_AUTH_SOCK = socket;
    const hostKey = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(folder, "fixture_host")], { stderr: "ignore" });
    expect(hostKey.success).toBe(true);
    const safeHostKey = (await readFile(join(folder, "fixture_host.pub"), "utf8")).trimEnd();
    const endpoint = parseEndpoint("customer.example", "ubuntu", 2222);
    const knownHostsPath = join(folder, "known_hosts");
    await writeFile(knownHostsPath, `[customer.example]:2222 ${safeHostKey}\n`);
    const base = join(folder, "state");
    const input = { base, id: "byo-fixture", endpoint, knownHostsPath };
    const order = await prepareOrder(input);
    const publicKey = (await prepareOrder(input)).publicKey;
    expect(publicKey).toBe(order.publicKey);
    expect((await readdir(join(base, input.id))).sort()).toEqual(["endpoint.json", "id_ed25519.pub", "known_hosts"]);
    expect(await isRevoked(order)).toBe(false);
    const hasOrderKey = () => Bun.spawnSync(["ssh-add", "-T", order.target.publicKeyPath], {
      env: { ...process.env, SSH_AUTH_SOCK: socket }, stdout: "ignore", stderr: "ignore",
    }).success;
    expect(hasOrderKey()).toBe(true);
    await expect(prepareOrder({ ...input, endpoint: { ...endpoint, host: "elsewhere.example" } })).rejects.toThrow("已绑定");
    await expect(loadOrder(base, "../escape")).rejects.toThrow("订单 ID 格式无效");
    await finishRevocation(order);
    await finishRevocation(order);
    expect(await isRevoked(order)).toBe(true);
    expect(hasOrderKey()).toBe(false);
    await expect(prepareOrder(input)).rejects.toThrow("已吊销");
  } finally {
    if (initialSocket === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = initialSocket;
    agent.kill("SIGTERM");
    await agent.exited;
    await rm(folder, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("按公钥字段移除本单身份，保留客户公钥和注释", async () => {
  const fixtureHome = await mkdtemp("/tmp/sck-revoke-");
  try {
    const dir = join(fixtureHome, ".ssh");
    await mkdir(dir, { mode: 0o700 });
    const orderKey = "A".repeat(68);
    const ownKey = "B".repeat(68);
    const keep = `# 注释 ssh-ed25519 ${orderKey}\nrestrict ssh-ed25519 ${ownKey} customer\n`;
    const keyFile = join(dir, "authorized_keys");
    await writeFile(keyFile, `${keep}from="192.0.2.4",command="echo hello" ssh-ed25519 ${orderKey} delivery\n`, { mode: 0o600 });
    const script = new TextEncoder().encode(await orderKeyRevocationScript());
    const child = Bun.spawn(["bash", "-s", "--", orderKey], { env: { ...process.env, HOME: fixtureHome }, stdin: script, stderr: "ignore", stdout: "pipe" });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe("SCK_ORDER_KEY_REVOKED_V1\n");
    expect(await readFile(keyFile, "utf8")).toBe(keep);
    expect(await readdir(dir)).toEqual(["authorized_keys"]);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});
