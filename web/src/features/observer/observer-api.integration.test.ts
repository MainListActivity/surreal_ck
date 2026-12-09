import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { CloseBoundedWebSocket } from "../../../test-utils/close-bounded-websocket";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { createBrowserConn } from "../../lib/surreal";
import { listObserverAudit } from "./observer-api";

const endpoint = process.env.LOCAL_SURREAL_URL;

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1" || !endpoint)(
  "管理人读回各类审计的令牌 ID、角色与操作人，支持已有的签发和作废记录", async () => {
    const db = new Surreal({ websocketImpl: CloseBoundedWebSocket });
    try {
      await db.connect(endpoint!, {
        authentication: {
          username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
          password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
        },
        reconnect: false,
      });
      const namespace = "observer_fixture";
      const database = "audit_" + crypto.randomUUID().replaceAll("-", "");
      await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE ${database};`).collect();
      await db.use({ namespace, database });
      const schema = (await loadTemplateScripts()).find(script => script.name.endsWith("-observer-aggregate-portal.surql"));
      if (!schema) throw new Error("缺少观察看板 schema");
      await db.query(schema.sql).collect();
      await db.query(`
        CREATE observer_access_token:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa SET
          token_hash = "fixture-token-hash", code_hash = "fixture-code-hash", role = "court", status = "revoked",
          label = "夹具查看者", expires_at = d"2026-12-06T08:00:00Z";
        CREATE observer_access_token:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb SET
          token_hash = "other-token-hash", code_hash = "other-code-hash", role = "committee", status = "active",
          label = "另一查看者", expires_at = d"2026-12-06T08:00:00Z";
        CREATE observer_access_audit SET action = "issued", token_id = observer_access_token:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,
          occurred_at = d"2026-12-06T07:00:00Z", actor = "fixture-operator";
        CREATE observer_access_audit SET action = "accessed", token_id = observer_access_token:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,
          occurred_at = d"2026-12-06T07:10:00Z", role = "court";
        CREATE observer_access_audit SET action = "revoked", token_id = observer_access_token:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,
          occurred_at = d"2026-12-06T07:20:00Z", actor = "fixture-operator";
        CREATE observer_access_audit SET action = "issued", token_id = observer_access_token:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,
          occurred_at = d"2026-12-06T07:30:00Z", actor = "another-operator";
      `).collect();
      const conn = createBrowserConn(db);
      const tokenId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const audit = { token_id: tokenId, role: "court" };
      expect(await listObserverAudit(conn, tokenId, 0, 2)).toStrictEqual([
        { ...audit, action: "revoked", occurred_at: "2026-12-06T07:20:00.000Z", actor: "fixture-operator" },
        { ...audit, action: "accessed", occurred_at: "2026-12-06T07:10:00.000Z" },
      ]);
      expect(await listObserverAudit(conn, tokenId, 2, 2)).toStrictEqual([
        { ...audit, action: "issued", occurred_at: "2026-12-06T07:00:00.000Z", actor: "fixture-operator" },
      ]);
    } finally {
      await db.close();
    }
  },
);
