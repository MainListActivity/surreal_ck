import { join } from "node:path";
import { verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";
import { env } from "../env";

export async function assertSelfHostedLicense(): Promise<string> {
  const directory = env.SELF_HOST_CONFIG_DIR;
  if (env.DEPLOYMENT_MODE !== "self-host" || !directory || !env.SELF_HOST_LICENSE_ID) {
    throw new Error("self-host installation configuration missing");
  }
  try {
    const [license, publicKeys] = await Promise.all([
      Bun.file(join(directory, "license.json")).json() as Promise<unknown>,
      Bun.file(join(directory, "license-key.pem")).text(),
    ]);
    verifySelfHostedLicense(license, publicKeys, env.SELF_HOST_LICENSE_ID);
  } catch {
    throw new Error("self-host license rejected");
  }
  return directory;
}
