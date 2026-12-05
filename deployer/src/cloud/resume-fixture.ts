import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createDeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { runDeliveryLoop } from "../resident";
import { authorization, grants, output } from "./fixtures";
import type { CloudSession } from "./types";
import { cloudWorker } from "./worker";

const [stateDir, baseUrl, token] = Bun.argv.slice(2);
if (!stateDir || !baseUrl || !token) throw new Error("missing fixture arguments");
const control = createDeliveryControlClient({ baseUrl, token });
const session: CloudSession = {
  identity: "temporary", accountId: "fixture", environment: {},
  permissions: async () => ({ missing: [], excess: false }),
  location: async () => ({ zone: "us-east-1a", image: "image-fixture" }),
  quota: async () => ({ ipv4: 32, vcpu: 32 }),
  inventory: async () => [],
  console: async () => "",
};
const event = (name: string) => appendFile(join(stateDir, "events"), name + "\n", { mode: 0o600 });
const worker = cloudWorker({
  authorization, control, stateDir, productionCidr: "203.0.113.8/32",
  adapters: { aws: { open: async () => session } },
  vault: { decrypt: async () => Buffer.from(JSON.stringify({ roleArn: grants.aws.roleArn })), erase: async () => {} },
  provisioner: {
    digest: async () => "a".repeat(64),
    apply: async () => { await event("apply"); return output; },
    closeSsh: async () => { await event("close-ssh"); },
  },
  host: {
    install: async () => { await event("install"); },
    revoke: async () => { await event("revoke"); },
    abandon: async () => { await event("abandon"); },
  },
});
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
await runDeliveryLoop({
  runStage: (signal, onClaimed) => worker(undefined, signal, onClaimed), sweep: async () => {}, stop: stop.signal,
  abortStage: new AbortController().signal,
  onStageError: () => console.error("worker error"), onSweepError: () => console.error("sweep error"), pollMs: 20,
});
