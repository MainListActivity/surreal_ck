import { env } from "../env";
import { ensurePlatformContentSchema } from "./schema";
import { migrateLegacyPlatformContentIfNeeded } from "./migrate-legacy";
import { closeSurrealBounded, createServerSurreal } from "../db/surreal-close";

if (!process.argv.includes("--writes-frozen")) {
  throw new Error("stop all old content writers, then pass --writes-frozen");
}
const root = createServerSurreal();
const source = createServerSurreal();
try {
  const authentication = { username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS };
  await root.connect(env.SURREAL_URL, { authentication });
  await root.use({ namespace: env.SURREAL_NS, database: env.CONTENT_DATABASE });
  await ensurePlatformContentSchema(root);
  await source.connect(env.SURREAL_URL, { authentication });
  await source.use({ namespace: env.SURREAL_NS, database: "_system" });
  const summary = await migrateLegacyPlatformContentIfNeeded({ source, target: root, writesFrozen: true });
  if (summary === "already-migrated") {
    console.info("[platform-content] already migrated");
  } else {
    console.info("[platform-content] migration verified", summary);
  }
} finally {
  await Promise.all([closeSurrealBounded(root), closeSurrealBounded(source)]);
}
