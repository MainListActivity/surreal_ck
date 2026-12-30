// 本地公司 fork 集成测试：082 会议文字记录与纪要的行权限。
//   surreal start --user root --pass root memory --bind 127.0.0.1:8000
//   RUN_LOCAL_SURREALDB_TESTS=1 bun test src/db/meeting-notes.integration.test.ts --preload ./test/setup-env.ts
import { afterEach, describe, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Hono } from "hono";
import { RecordId, Surreal } from "surrealdb";
import type { AppBindings } from "../hono-types";
import type { MinutesInput } from "../meeting/minutes";
import { handleError } from "../middleware/error";
import { createMeetingNotesRoutes } from "../routes/meeting-notes";

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const namespace = process.env.LOCAL_SURREAL_NS ?? "main";

async function member(database: string, email: string): Promise<Surreal> {
  const db = new Surreal();
  opened.push(db);
  await db.connect(url, { namespace, database });
  await db.signin({ namespace, database, access: "participant", variables: { email, password: "pass" } });
  return db;
}

/** 越权写入可能报错，也可能静默不生效；结果以 root 读回为准。 */
async function attempt(promise: Promise<unknown>): Promise<void> {
  await promise.catch(() => undefined);
}

async function setup(): Promise<{ database: string; root: Surreal }> {
  const database = `meeting_notes_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const root = new Surreal();
  opened.push(root);
  await root.connect(url, {
    authentication: { username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root" },
  });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database};`).collect();
  await root.use({ namespace, database });
  await root.query(`
    DEFINE TABLE user SCHEMAFULL PERMISSIONS FOR select FULL;
    DEFINE FIELD email ON TABLE user TYPE string;
    DEFINE FIELD password ON TABLE user TYPE string;
    DEFINE FIELD kind ON TABLE user TYPE string DEFAULT "human";
    DEFINE FIELD disabled_at ON TABLE user TYPE option<datetime>;
    DEFINE ACCESS participant ON DATABASE TYPE RECORD
      SIGNIN (SELECT * FROM user WHERE email = $email AND crypto::argon2::compare(password, $password))
      DURATION FOR SESSION 1h;
    DEFINE FUNCTION fn::current_user() -> option<record<user>> {
      IF $auth != NONE { IF record::tb($auth) = 'user' { RETURN $auth; }; RETURN NONE; };
      RETURN NONE;
    } PERMISSIONS FULL;
    CREATE user:host CONTENT { email: "host@example.com", password: crypto::argon2::generate("pass") };
    CREATE user:other CONTENT { email: "other@example.com", password: crypto::argon2::generate("pass") };
    CREATE user:gone CONTENT { email: "gone@example.com", password: crypto::argon2::generate("pass"), disabled_at: time::now() };
  `).collect();
  const script = (await loadTemplateScripts()).find((candidate) => candidate.name === "082-meeting-notes.surql");
  if (!script) throw new Error("missing 082-meeting-notes.surql");
  await root.query(script.sql).collect();
  await root.query("DEFINE TABLE roster_meeting SCHEMAFULL PERMISSIONS NONE;").collect();
  const calendar = (await loadTemplateScripts()).find(candidate => candidate.version === 123);
  if (!calendar) throw new Error("missing meeting calendar");
  await root.query(calendar.sql).collect();

  return { database, root };
}

describe("meeting_note / meeting_utterance 行权限", () => {
  localSurrealTest("主持人建记录并追加发言；其他成员只读；发言不可改；网关会话不可见", async () => {
    const { database, root } = await setup();
    const host = await member(database, "host@example.com");
    const other = await member(database, "other@example.com");
    const gone = await member(database, "gone@example.com");
    const note = new RecordId("meeting_note", "room-1");
    const now = new Date();

    await host.query(`CREATE $note CONTENT {
      kind: "private", host: user:host, title: "周例会", started_at: $now,
      participants: [{ id: "PA_host", name: "主持人", role: "host" }]
    }`, { note, now }).collect();
    await attempt(other.query(`CREATE meeting_note:room-2 CONTENT {
      kind: "private", host: user:host, title: "冒充", started_at: time::now()
    }`).collect());

    const rows = [1, 2].map((seq) => ({
      id: new RecordId("meeting_utterance", ["room-1", now.getTime() + seq, seq]),
      note, seq, speaker_id: "PA_host", speaker_name: "主持人", text: `第${seq}句`, at: new Date(now.getTime() + seq),
    }));
    await host.query("INSERT IGNORE INTO meeting_utterance $rows", { rows }).collect();
    // 重放同一批定稿不报错、不重复。
    await host.query("INSERT IGNORE INTO meeting_utterance $rows", { rows }).collect();
    await attempt(other.query("INSERT INTO meeting_utterance $row", {
      row: { ...rows[0], id: new RecordId("meeting_utterance", ["room-1", 1, 99]), seq: 99, text: "伪造" },
    }).collect());

    const [seen] = await other.query<[{ seq: number; text: string }[]]>(
      "SELECT seq, text, at FROM meeting_utterance WHERE note = $note ORDER BY at", { note },
    ).collect();
    expect(seen.map((row) => row.text)).toEqual(["第1句", "第2句"]);
    const [hidden] = await gone.query<[unknown[]]>("SELECT * FROM meeting_note").collect();
    expect(hidden).toHaveLength(0);

    await host.query("UPDATE $note SET minutes_status = 'ready', minutes = { summary: '已讨论' }", { note }).collect();
    await attempt(other.query("UPDATE $note SET title = '被改了'", { note }).collect());
    await attempt(host.query("UPDATE meeting_utterance SET text = '被改了' WHERE note = $note", { note }).collect());
    await attempt(host.query("DELETE meeting_utterance WHERE note = $note", { note }).collect());
    const [[after]] = await root.query<[[{ title: string; minutes_status: string }]]>("SELECT title, minutes_status FROM $note", { note }).collect();
    expect(after).toEqual({ title: "周例会", minutes_status: "ready" });
    const [texts] = await root.query<[string[]]>("SELECT VALUE text FROM meeting_utterance ORDER BY at").collect();
    expect(texts).toEqual(["第1句", "第2句"]);
    const [notes] = await root.query<[unknown[]]>("SELECT VALUE id FROM meeting_note").collect();
    expect(notes).toHaveLength(1);
  });

  localSurrealTest("纪要接口：主持人会话读取记录与案件背景，后台生成后写回；非主持人 403、无记录 404", async () => {
    for (const [caseZone, creation, firstZone] of [
      ["America/Phoenix", "Asia/Shanghai", "Asia/Shanghai"],
      [undefined, "America/Phoenix", "Asia/Shanghai"],
      [undefined, undefined, "America/Phoenix"],
    ] as const) {
      const { database, root } = await setup();
      await root.query(`
        DEFINE TABLE bankruptcy_case SCHEMAFULL PERMISSIONS FOR select FULL;
        DEFINE FIELD paper_zone ON bankruptcy_case TYPE option<string>;
        DEFINE FIELD case_name ON TABLE bankruptcy_case TYPE string;
        DEFINE FIELD case_number ON TABLE bankruptcy_case TYPE option<string>;
        CREATE bankruptcy_case:current CONTENT { paper_zone: $caseZone, case_name: "华东机械破产清算案", case_number: "（2026）沪03破12号" };
      `, { caseZone }).collect();
      const room = "0b0e8c2a-1111-4222-8333-444455556666";
      const note = new RecordId("meeting_note", room);
      const start = new Date("2026-12-02T02:00:00Z");
      const host = await member(database, "host@example.com");
      await host.query(`CREATE $note CONTENT {
        kind: "private", host: user:host, title: "周例会", context: "议程：审查进度", creation_zone: $creation, started_at: $start,
        participants: [{ id: "PA_host", name: "王律师", role: "host" }]
      }`, { note, start, creation }).collect();
      await host.query("INSERT IGNORE INTO meeting_utterance $rows", { rows: [2, 1].map((seq) => ({
        id: new RecordId("meeting_utterance", [room, start.getTime() + seq * 1000, seq]),
        note, seq, speaker_id: "PA_host", speaker_name: "王律师", text: `第${seq}句`, at: new Date(start.getTime() + seq * 1000),
      })) }).collect();

      const inputs: MinutesInput[] = [];
      const jobs: Promise<void>[] = [];
      const app = (email: string) => new Hono<AppBindings>().onError(handleError).route("/", createMeetingNotesRoutes({
        workspaceScope: { resolveCollaborationScope: async () => ({ kind: "participant", scope: { db: database, ac: "participant" } }) } as never,
        requireUser: () => async (c, next) => {
          c.set("user", { subject: email, rawToken: email, email, raw: { db: database, ac: "participant" } } as never);
          await next();
        },
        openCallerSession: (token) => member(database, token),
        generator: { model: "gemini-test", generate: async (input) => {
          inputs.push(input);
          return { summary: "讨论了审查进度。", topics: [], decisions: [], actionItems: ["1 日内", "下周三"].map(dueSaid => ({
            task: "核对", owner: null, dueSaid, due: "2026-12-03", refs: [1],
          })), openQuestions: [], caveats: [] };
        } },
        onJob: (job) => jobs.push(job),
      }));

      const forbidden = await app("other@example.com").request(`/api/meeting/notes/${room}/minutes`, { method: "POST" });
      expect(forbidden.status).toBe(403);
      const missing = await app("host@example.com").request("/api/meeting/notes/0b0e8c2a-1111-4222-8333-000000000000/minutes", { method: "POST" });
      expect(missing.status).toBe(404);
      const reader = await member(database, "other@example.com");
      for (const zone of [firstZone, firstZone === "Asia/Shanghai" ? "America/Phoenix" : "Asia/Shanghai"]) {
        const accepted = await app("host@example.com").request(`/api/meeting/notes/${room}/minutes`, {
          method: "POST", headers: { "X-Display-Time-Zone": zone },
        });
        expect(accepted.status).toBe(202);
        await Promise.all(jobs);

        const [[result]] = await reader.query<[unknown[]]>("SELECT deadline_zone, minutes FROM $note", { note }).collect();
        expect(result).toMatchObject({ deadline_zone: "America/Phoenix", minutes: {
          deadlineTimeZone: "America/Phoenix", actionItems: [{ due: "2026-12-02" }, { due: "2026-12-09" }],
        } });
      }
      expect(inputs.map(input => input.timeZone)).toEqual(["America/Phoenix", "America/Phoenix"]);
      expect(inputs[0]!.utterances.map((item) => item.text)).toEqual(["第1句", "第2句"]);
      expect(inputs[0]!.utterances[0]!.at.toISOString()).toBe("2026-12-02T02:00:01.000Z");
      expect(inputs[0]!.caseInfo).toMatchObject({ caseName: "华东机械破产清算案", caseNumber: "（2026）沪03破12号" });
      expect(inputs[0]!.context).toBe("议程：审查进度");
      const [[saved]] = await root.query<[[{ minutes_status: string; minutes_model: string; minutes: { summary: string } }]]>(
        "SELECT minutes_status, minutes_model, minutes FROM $note", { note },
      ).collect();
      expect(saved).toMatchObject({ minutes_status: "ready", minutes_model: "gemini-test", minutes: { summary: "讨论了审查进度。" } });
    }
  });
});
