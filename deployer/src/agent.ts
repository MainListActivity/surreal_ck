import { createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { assertSshPath, DeliveryError } from "./ssh";

const addConstrainedIdentity = 25;
const constrainLifetime = 1;
const agentSuccess = 6;
const lifetimeSeconds = 3600;

function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function sshString(value: Uint8Array | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([uint32(bytes.length), bytes]);
}

export async function orderAgent(): Promise<string> {
  const path = process.env.SSH_AUTH_SOCK;
  const stat = path && isAbsolute(path) ? await lstat(path).catch(() => undefined) : undefined;
  if (!path || !stat?.isSocket() || stat.uid !== process.getuid?.()) {
    throw new DeliveryError("请在当前用户的独立 OpenSSH agent 中准备订单密钥（ssh-agent bash）。");
  }
  assertSshPath(path);
  return path;
}

export function orderPublicKey(privateKey: KeyObject, orderId: string): string {
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  if (!x || privateKey.asymmetricKeyType !== "ed25519") throw new DeliveryError("订单 Ed25519 密钥格式无效。");
  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(Buffer.from(x, "base64url"))]);
  return `ssh-ed25519 ${blob.toString("base64")} maplayer-order:${orderId}`;
}

export async function addOrderKey(socket: string, orderId: string, privateKey = generateKeyPairSync("ed25519").privateKey): Promise<string> {
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  const { d } = privateKey.export({ format: "jwk" });
  if (!x || !d) throw new DeliveryError("无法生成 Ed25519 订单密钥。");

  const keyType = "ssh-ed25519";
  const comment = `maplayer-order:${orderId}`;
  const publicValue = Buffer.from(x, "base64url");
  const seed = Buffer.from(d, "base64url");
  const publicBlob = Buffer.concat([sshString(keyType), sshString(publicValue)]);
  const secretKey = Buffer.concat([seed, publicValue]);
  const secretField = sshString(secretKey);
  // RFC 9987 §5.2.3 / §5.2.7.1。私钥只通过本地 Unix socket 交给限时 agent。
  const payload = Buffer.concat([
    Buffer.from([addConstrainedIdentity]), publicBlob, secretField, sshString(comment),
    Buffer.from([constrainLifetime]), uint32(lifetimeSeconds),
  ]);
  const request = Buffer.concat([uint32(payload.length), payload]);
  try {
    const accepted = await new Promise<boolean>((resolve) => {
      const connection = createConnection({ path: socket });
      let response = Buffer.alloc(0);
      const done = (success: boolean) => {
        connection.destroy();
        resolve(success);
      };
      const timer = setTimeout(() => done(false), 5_000);
      connection.once("close", () => { clearTimeout(timer); resolve(false); });
      connection.once("error", () => done(false));
      connection.once("connect", () => connection.write(request));
      connection.on("data", (chunk: Buffer) => {
        if (chunk.length + response.length > 5) return done(false);
        response = Buffer.concat([response, chunk]);
        if (response.length === 5) done(response.readUInt32BE() === 1 && response[4] === agentSuccess);
      });
    });
    if (!accepted) throw new DeliveryError("OpenSSH agent 未接受限时订单密钥。");
    return `${keyType} ${publicBlob.toString("base64")} ${comment}`;
  } finally {
    seed.fill(0);
    secretKey.fill(0);
    secretField.fill(0);
    payload.fill(0);
    request.fill(0);
  }
}
