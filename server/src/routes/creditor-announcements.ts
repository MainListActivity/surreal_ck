import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { DateTime, StringRecordId } from "surrealdb";
import { z } from "zod";
import {
  ANNOUNCEMENT_CATEGORIES,
  redactClaimPortalLinks,
} from "@surreal-ck/shared/creditor-announcements";
import { createCallerSession } from "../ai/caller-session";
import { caseProgress, changeAnnouncement, createAnnouncement, listAnnouncements, type AnnouncementSession } from "../creditor-announcements/manage";
import type { PublicAnnouncementReader } from "../creditor-announcements/public-reader";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { closeSurrealBounded } from "../db/surreal-close";

const memberPath = "/api/workspaces/:slug/creditor-announcements";
const publicPath = "/api/public/announcements/:slug";

const content = z.strictObject({
  title: z.string().trim().min(1).max(200),
  category: z.enum(ANNOUNCEMENT_CATEGORIES),
  case_name: z.string().trim().min(1).max(200),
  debtor_name: z.string().trim().min(1).max(200),
  body_markdown: z.string().trim().min(1).max(24000),
  filing_deadline: z.iso.date().nullish().transform((value) => value ?? null),
  meeting_preview: z.string().trim().max(2000).nullish().transform((value) => value || null),
  contact_info: z.string().trim().max(1000).nullish().transform((value) => value || null),
}).refine((value) => Object.values(value).every((field) => field === null || redactClaimPortalLinks(field) === field),
  "公告中不能包含专属申报链接");

const mutation = z.strictObject({
  expected_updated_at: z.iso.datetime(),
  change: z.discriminatedUnion("action", [
    z.strictObject({ action: z.enum(["edit", "revise"]), content }),
    z.strictObject({ action: z.enum(["publish", "unpublish", "archive"]) }),
    z.strictObject({ action: z.literal("pin"), pinned: z.boolean() }),
  ]),
});

type Options = {
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  workspaceScope: Pick<WorkspaceScopeModule, "resolveCollaborationScope">;
  resolveWorkspace: (slug: string) => Promise<{ dbName: string } | null>;
  publicReader: PublicAnnouncementReader;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  openCallerSession?: (token: string) => Promise<AnnouncementSession>;
};

const denied = () => new HttpError(403, "creditor-announcement-member-required", "需要目标工作区的有效成员身份");
const limitBody = bodyLimit({
  maxSize: 160 * 1024,
  onError: () => { throw new HttpError(413, "creditor-announcement-too-large", "公告内容超出长度限制"); },
});

async function readInput<T>(c: Context<AppBindings>, schema: z.ZodType<T>): Promise<T> {
  const result = schema.safeParse(await c.req.json().catch(() => null));
  if (result.success) return result.data;
  const privateLink = result.error.issues.find(({ code }) => code === "custom");
  throw new HttpError(400, "creditor-announcement-invalid", privateLink?.message ?? "请检查公告必填字段、日期和内容长度");
}

export function createCreditorAnnouncementRoutes(options: Options) {
  const routes = new Hono<AppBindings>();
  const user = (options.requireUser ?? requireOidc)();
  const openSession = options.openCallerSession ?? ((token) => createCallerSession(token, { logQueries: false }));

  async function withMember<T>(c: Context<AppBindings>, slug: string, run: (db: AnnouncementSession) => Promise<T>, write = false) {
    const { db, ac } = c.var.user.raw;
    if (typeof db !== "string" || (ac !== "admin" && ac !== "participant")) throw denied();
    const scope = await options.workspaceScope.resolveCollaborationScope({
      subject: c.var.user.subject,
      workspaceSlug: slug,
      dbName: db,
    });
    if (scope.kind !== "participant" || scope.scope.db !== db) throw denied();
    if (write) await options.assertWorkspaceWritable?.(db);
    const session = await openSession(c.var.user.rawToken).catch(() => { throw denied(); });
    try {
      return await run(session);
    } finally {
      await closeSurrealBounded(session);
    }
  }

  routes.get(publicPath, async (c) => {
    c.header("Cache-Control", "no-store");
    const slug = c.req.param("slug");
    const workspace = await options.resolveWorkspace(slug);
    if (c.req.query("summary") === "1") {
      return c.json({ announcement: workspace ? await options.publicReader.summary(workspace.dbName, slug) : null });
    }
    return c.json({ announcements: workspace ? await options.publicReader.list(workspace.dbName) : [] });
  });

  routes.get(memberPath, user, async (c) => {
    c.header("Cache-Control", "no-store");
    const announcements = await withMember(c, c.req.param("slug"), listAnnouncements);
    return c.json({ announcements });
  });
  routes.post(memberPath, user, limitBody, async (c) => {
    const input = await readInput(c, content);
    const announcement = await withMember(c, c.req.param("slug"), (db) => createAnnouncement(db, input), true);
    return c.json({ announcement }, 201);
  });
  routes.get(`${memberPath}/progress`, user, async (c) => {
    c.header("Cache-Control", "no-store");
    const progress = await withMember(c, c.req.param("slug"), caseProgress);
    return c.json({ progress });
  });
  routes.post(`${memberPath}/:id/actions`, user, limitBody, async (c) => {
    const id = c.req.param("id");
    if (!/^creditor_announcement:(?:[\w-]{1,128}|⟨[\w-]{1,128}⟩)$/u.test(id)) {
      throw new HttpError(400, "creditor-announcement-id-invalid", "公告记录无效");
    }
    const { expected_updated_at, change } = await readInput(c, mutation);
    const announcement = await withMember(c, c.req.param("slug"), (db) =>
      changeAnnouncement(db, new StringRecordId(id), new DateTime(expected_updated_at), change), true);
    return c.json({ announcement });
  });
  return routes;
}
