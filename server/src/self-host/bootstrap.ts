import { join } from "node:path";
import { selfHostedAdmin } from "@surreal-ck/shared/self-host-license";
import { probeNativeQuotaHttp, verifyNativeQuotaRootHandshake } from "../db/native-quota/startup-gate";
import { SELF_HOSTED_PLAN_KEY } from "../db/quota-plan-seed";
import { closeRootConnection, initRootConnection } from "../db/root-connection";
import { createWorkspaceCreator } from "../workspaces/create-workspace";
import { createWorkspaceScopeModule } from "../workspaces/workspace-scope";
import { assertSelfHostedLicense } from "./license";

async function bootstrap() {
  const directory = await assertSelfHostedLicense();
  const { subject, email, name, slug } = selfHostedAdmin.parse(await Bun.file(join(directory, "admin.json")).json());
  await probeNativeQuotaHttp({ production: true });
  await initRootConnection();
  await verifyNativeQuotaRootHandshake();

  const scope = createWorkspaceScopeModule();
  const before = await scope.listWorkspaces({ subject });
  if (before.canCreate) throw new Error("unexpected global workspace creation switch");
  if (before.workspaces.length === 0) {
    const result = await createWorkspaceCreator().createWorkspace({
      operationId: `self-host-bootstrap:${JSON.stringify([subject, slug])}`,
      subject, email, name, slug, resourceSource: { planKey: SELF_HOSTED_PLAN_KEY, sourceKind: "manual" },
    });
    if (result.kind !== "created") throw new Error("initial workspace provisioning did not complete");
  }

  const after = await scope.getDefaultScope({ subject });
  if (after.kind !== "scope" || after.scope.ac !== "admin" || after.canCreateWorkspace
    || !await scope.hasCurrentAdminScope({ subject, dbName: after.scope.db, workspaceSlug: slug })) {
    throw new Error("initial workspace scope not ready");
  }
}

try {
  await bootstrap();
} catch {
  console.error("self-host first administrator bootstrap rejected");
  process.exitCode = 1;
} finally {
  await closeRootConnection();
}
