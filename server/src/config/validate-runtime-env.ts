import { env } from "../env";
import { auditFeatureConfig } from "./feature-config";

const gaps = auditFeatureConfig(env).filter((gap) => gap.gate);
if (gaps.length) {
  for (const gap of gaps) {
    console.error(`feature-config missing ${gap.feature}: ${gap.missingKeys.join(",")}`);
  }
  process.exit(1);
}
console.log("feature-config gate: ok");
