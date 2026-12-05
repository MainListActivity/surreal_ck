import { resolve } from "node:path";
import { imageNames, type ImageName, type SelfHostRelease } from "./bundle";
import type { Order } from "./order";
import { DeliveryError, runSsh, type executeSsh, type SshAudit } from "./ssh";

export const hostScript = (name: string) => Bun.file(new URL(`../scripts/${name}`, import.meta.url)).text();

export function rootShell(order: Order, extra: readonly string[] = ["-s"]): string[] {
  return [...(order.target.user === "root" ? [] : ["sudo", "-n"]), "bash", ...extra];
}

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return `sha256:${hasher.digest("hex")}`;
}

export async function stageArtifacts(input: {
  order: Order; binding: string; release: SelfHostRelease; directory: string; archives: ImageName[];
  audit: SshAudit[]; signal?: AbortSignal; execute?: typeof executeSsh;
  upgradePrelude?: string;
}) {
  const { order, binding, release, directory, audit, signal, execute } = input;
  const script = `${await hostScript("host-common.sh")}\n${input.upgradePrelude ?? ""}\n${await hostScript("artifact.sh")}`;
  const files = [
    { name: "web.tar.gz", digest: release.webDigest },
    ...imageNames.filter(name => input.archives.includes(name))
      .map(name => ({ name: `${name}.tar`, digest: release.images[name].archiveDigest })),
  ];
  for (const file of files) {
    const path = resolve(directory, file.name);
    if (!file.digest || await sha256File(path) !== file.digest) {
      throw new DeliveryError(`本地发布包文件 ${file.name} 与签名清单不一致。`);
    }
    const digest = file.digest;
    const remote = (operation: string) => rootShell(order, ["-c", script, "sck-artifact", operation, binding, file.name, digest]);
    const present = await runSsh({
      target: order.target, step: "check-artifact", remote: remote("check"), script: "", audit, signal,
      parse: output => ({ "SCK_ARTIFACT_V1 present\n": true, "SCK_ARTIFACT_V1 missing\n": false })[output],
    }, execute);
    if (!present) {
      await runSsh({
        target: order.target, step: "transfer-artifact", remote: remote("receive"), script: Bun.file(path), timeoutMs: 60 * 60_000,
        audit, signal, parse: output => output === "SCK_ARTIFACT_V1 present\n" ? true : undefined,
      }, execute);
    }
  }
}
