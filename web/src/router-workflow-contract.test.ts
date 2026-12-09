import { expectTypeOf, test } from "bun:test";
import type * as Protocol from "@surreal-ck/shared";
import type * as Router from "@surreal-ck/shared/router-workflow.types";

test("Router 共享入口与现有调用者使用同一组 DTO", () => {
  expectTypeOf<Router.CandidateOption>().toEqualTypeOf<Protocol.CandidateOption>();
  expectTypeOf<Router.ResolvedRecord>().toEqualTypeOf<Protocol.ResolvedRecord>();
  expectTypeOf<Router.ResumeDecision>().toEqualTypeOf<Protocol.ResumeDecision>();
  expectTypeOf<Router.WorkflowSuspendedEvent>().toEqualTypeOf<Protocol.WorkflowSuspendedEvent>();
});
