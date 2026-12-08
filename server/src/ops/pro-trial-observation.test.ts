import { expect, test } from "bun:test";
import { ProTrialObservation } from "./pro-trial-observation";

const updatedAt = "2026-12-07T00:00:00.000Z";
const grant = {
  enabled: true,
  approved_by: "fixture-operator",
  updated_at: updatedAt,
  consumed_at: null,
  consumed_workspace: null,
  regranted_at: null,
};
const consumed = {
  ...grant,
  enabled: false,
  consumed_at: updatedAt,
  consumed_workspace: "workspace:trial",
};

test.each([
  { eligibility: null, state: "missing", eligible: null },
  { eligibility: { ...grant, enabled: false }, state: "disabled", eligible: false },
  { eligibility: consumed, state: "consumed", eligible: false },
  { eligibility: { ...grant, regranted_at: updatedAt }, state: "enabled", eligible: true },
])("运营只读核定区分资格 $state", async ({ eligibility, state, eligible }) => {
  const observation = new ProTrialObservation(async () => ({
    async query() {
      return [{
        serverTime: updatedAt,
        account: { id: "billing_account:trial", account_key: "trial", status: "active" },
        membership: { role: "admin", status: "active" },
        eligibility,
        trials: [], slots: [], claims: [],
      }];
    },
  }));

  expect(await observation.account("trial", "fixture-admin")).toMatchObject({
    eligibilityState: state, eligible, eligibility,
  });
});
