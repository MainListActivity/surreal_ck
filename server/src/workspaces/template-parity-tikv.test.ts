import { tikvShardSuite } from "../../test/tikv-shard";

tikvShardSuite("template_parity", "./src/workspaces/create-workspace.integration.test.ts", {
  RUN_LOCAL_SURREALDB_WORKSPACE_PROVISIONING_TESTS: "1", SURREAL_PROVISIONING_TIKV: "1",
});
