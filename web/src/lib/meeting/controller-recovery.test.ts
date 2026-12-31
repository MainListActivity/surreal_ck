import { test } from "bun:test";
import { recoveryCases } from "./controller-recovery-fixture";

for (const [name, run] of Object.entries(recoveryCases)) {
  test(`V1 meeting response: ${name}`, async () => {
    console.info("MEETING_RESPONSE_WITNESS", name, JSON.stringify(await run()));
  });
}
