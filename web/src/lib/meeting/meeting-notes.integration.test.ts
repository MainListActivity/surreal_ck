// 本地公司 fork 集成测试：会议记录数据层的真实 SurrealQL（082 权限下以成员身份执行）。
//   surreal start --user root --pass root memory --bind 127.0.0.1:8000
//   RUN_LOCAL_SURREALDB_TESTS=1 bun test src/lib/meeting/meeting-notes.integration.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { CloseBoundedWebSocket } from "../../../test-utils/close-bounded-websocket";

import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { createBrowserConn, type SurrealConn } from "../surreal";
import {
  listMeetingNotes, loadMeetingNote, meetingNoteMarkdown, openMeetingNote, saveUtterances, updateMeetingNote,
} from "./meeting-notes";

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];
afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const namespace = process.env.LOCAL_SURREAL_NS ?? "main";

async function setup(): Promise<{ host: SurrealConn; other: SurrealConn; root: Surreal }> {
  const database = `meeting_notes_web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const root = new Surreal({ websocketImpl: CloseBoundedWebSocket });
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
  `).collect();
  const script = (await loadTemplateScripts()).find((candidate) => candidate.name === "082-meeting-notes.surql");
  if (!script) throw new Error("missing 082-meeting-notes.surql");
  await root.query(script.sql).collect();
  await root.query("DEFINE TABLE roster_meeting SCHEMAFULL PERMISSIONS NONE;").collect();
  const calendar = (await loadTemplateScripts()).find(candidate => candidate.version === 123);
  if (!calendar) throw new Error("missing meeting calendar");
  await root.query(calendar.sql).collect();
  const member = async (email: string) => {
    const db = new Surreal({ websocketImpl: CloseBoundedWebSocket });
    opened.push(db);
    await db.connect(url, { namespace, database });
    await db.signin({ namespace, database, access: "participant", variables: { email, password: "pass" } });
    return createBrowserConn(db);
  };
  return { host: await member("host@example.com"), other: await member("other@example.com"), root };
}

describe("会议记录数据层 · 真实 fork", () => {
  localSurrealTest("建档、续记、追加发言、改名称背景、列表与详情读取、Markdown 导出", async () => {
    const { host, other } = await setup();
    const room = "0b0e8c2a-1111-4222-8333-444455556666";
    const start = new Date("2026-12-02T02:00:00Z");
    const participants = [{ id: "PA_host", name: "王律师", role: "host" }];
    await openMeetingNote(host, { room, kind: "private", title: "周例会", startedAt: start, participants });
    // 重复建档（刷新页面后恢复转写）不覆盖原标题与开始时间。
    await openMeetingNote(host, { room, kind: "private", title: "另一个标题", startedAt: new Date(), participants });
    await saveUtterances(host, room, [
      { seq: 1, speakerId: "PA_host", speaker: "王律师", text: "好，我们开始。", at: start.getTime() + 1_000 },
      { seq: 2, speakerId: "PA_li", speaker: "李助理", text: "审查完了九十八笔。", at: start.getTime() + 2_000 },
    ]);
    await saveUtterances(host, room, [{ seq: 2, speakerId: "PA_li", speaker: "李助理", text: "审查完了九十八笔。", at: start.getTime() + 2_000 }]);
    await updateMeetingNote(host, room, {
      context: "议程：审查进度", endedAt: new Date(start.getTime() + 600_000),
      participants: [...participants, { id: "PA_li", name: "李助理", role: "speaker" }],
    });

    const [listed] = await listMeetingNotes(other);
    expect(listed).toMatchObject({ room, title: "周例会", kind: "private", minutesStatus: "none", mine: false });
    expect(listed!.startedAt.toISOString()).toBe(start.toISOString());
    expect((await listMeetingNotes(host))[0]!.mine).toBe(true);

    const loaded = await loadMeetingNote(other, room);
    expect(loaded?.note.context).toBe("议程：审查进度");
    expect(loaded?.note.participants.map((person) => person.name)).toEqual(["王律师", "李助理"]);
    expect(loaded?.utterances.map((item) => `${item.speakerName}:${item.text}`)).toEqual(["王律师:好，我们开始。", "李助理:审查完了九十八笔。"]);
    expect(meetingNoteMarkdown(loaded!.note, loaded!.utterances)).toContain(`2. [${new Date(start.valueOf() + 2000).toLocaleTimeString("zh-CN", { hour12: false })}] **李助理**：审查完了九十八笔。`);

    await updateMeetingNote(host, room, { context: null, title: "周例会（改）" });
    const cleared = await loadMeetingNote(host, room);
    expect(cleared?.note.context).toBeUndefined();
    expect(cleared?.note.title).toBe("周例会（改）");
    expect(await loadMeetingNote(host, "0b0e8c2a-1111-4222-8333-000000000000")).toBeNull();
  });
});
