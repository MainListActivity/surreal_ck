import { tikvShardSuite } from "../../test/tikv-shard";

tikvShardSuite("test_kit_recovery", "./src/test-kit/service.integration.test.ts", {
  RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS: "1", SURREAL_TEST_KIT_TIKV: "1",
});
