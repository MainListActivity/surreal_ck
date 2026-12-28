import { expect, test } from "bun:test";
import { assertContentReaderAccessReady, defineContentReaderAccess } from "./reader-access";

const config = { jwksUrl: "https://idp.example.invalid/jwks", issuer: "https://idp.example.invalid", audience: "synthetic-app" };

test("reader readiness compares the entire engine canonical definition without writes", async () => {
  let definition = "";
  await defineContentReaderAccess({ async query(sql) { definition = sql; return []; } }, config);
  // Canonical INFO rendering observed from the real CI engine: quote and operator
  // formatting differs, but all predicates, duration and configured values remain.
  let canonical = definition.replace("ACCESS OVERWRITE", "ACCESS").replaceAll('"', "'")
    .replaceAll("NOT IN", "NOTINSIDE").replaceAll(" IN ", " INSIDE ").replace(/;\s*\}/gu, " }").trim().replace(/;$/u, "");
  const db = { async query(sql: string) {
    expect(sql).toBe("INFO FOR DB;");
    return [{ accesses: { content_reader: canonical } }];
  } };
  await assertContentReaderAccessReady(db, config);
  canonical = canonical.replace("synthetic-app", "different-app");
  await expect(assertContentReaderAccessReady(db, config)).rejects.toThrow("not ready");
  canonical = "";
  await expect(assertContentReaderAccessReady(db, config)).rejects.toThrow("not ready");
});
