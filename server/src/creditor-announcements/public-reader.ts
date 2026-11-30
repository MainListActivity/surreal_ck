import { z } from "zod";
import {
  ANNOUNCEMENT_CATEGORIES,
  creditorAnnouncementsPath,
  redactClaimPortalLinks,
  type CreditorAnnouncementSummary,
  type PublishedCreditorAnnouncement,
} from "@surreal-ck/shared/creditor-announcements";
import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { HttpError } from "../http-error";

type ReaderOptions = {
  url?: string;
  namespace?: string;
  loadProof?: (database: string) => Promise<string | undefined>;
};

const summaryRow = z.object({
  title: z.string(),
  case_name: z.string(),
  debtor_name: z.string(),
  filing_deadline: z.string().nullish(),
  meeting_preview: z.string().nullish(),
  contact_info: z.string().nullish(),
});
const publicRows = z.array(summaryRow.extend({
  category: z.enum(ANNOUNCEMENT_CATEGORIES),
  body_markdown: z.string(),
  pinned: z.boolean(),
  version: z.number().int().positive(),
  published_at: z.iso.datetime({ offset: true }),
}));
const summaryRows = z.array(summaryRow).max(1);

const unavailable = () => new HttpError(503, "creditor-announcements-unavailable", "公告暂时无法加载，请稍后再试");

function summaryFields(row: z.infer<typeof summaryRow>): Omit<CreditorAnnouncementSummary, "path"> {
  return {
    title: redactClaimPortalLinks(row.title),
    case_name: redactClaimPortalLinks(row.case_name),
    debtor_name: redactClaimPortalLinks(row.debtor_name),
    filing_deadline: row.filing_deadline ?? null,
    meeting_preview: row.meeting_preview ? redactClaimPortalLinks(row.meeting_preview) : null,
    contact_info: row.contact_info ? redactClaimPortalLinks(row.contact_info) : null,
  };
}

async function loadReaderProof(database: string): Promise<string | undefined> {
  // Root 仅用于读取迁移初始化的凭证。公告由具备固定投影的 SurrealDB API 读取。
  const db = await getRootDatabaseSession(database);
  const [proof] = await db.query<[string | undefined]>(
    "SELECT VALUE secret FROM ONLY creditor_announcement_reader:origin TIMEOUT 3s;",
  );
  return proof;
}

export function createPublicAnnouncementReader(options: ReaderOptions = {}) {
  const origin = new URL(options.url ?? env.SURREAL_URL);
  if (origin.protocol === "ws:") origin.protocol = "http:";
  if (origin.protocol === "wss:") origin.protocol = "https:";
  const prefix = origin.pathname.replace(/\/(?:rpc\/?)?$/u, "");
  const namespace = encodeURIComponent(options.namespace ?? env.SURREAL_NS);
  const loadProof = options.loadProof ?? loadReaderProof;
  const proofs = new Map<string, { expires: number; proof: Promise<string> }>();

  function workspaceProof(database: string) {
    const now = Date.now();
    const cached = proofs.get(database);
    if (cached && cached.expires > now) return cached.proof;
    if (proofs.size >= 128) {
      const oldest = proofs.keys().next().value;
      if (oldest) proofs.delete(oldest);
    }
    const proof = loadProof(database).then((key) => {
      if (!key) throw unavailable();
      return key;
    }).catch(() => {
      if (proofs.get(database)?.proof === proof) proofs.delete(database);
      throw unavailable();
    });
    proofs.set(database, { expires: now + 300_000, proof });
    return proof;
  }

  async function read(database: string, summary: boolean): Promise<unknown> {
    if (!/^ws_[a-z0-9_]+$/u.test(database)) throw unavailable();
    const url = new URL(origin);
    url.pathname = `${prefix}/api/${namespace}/${database}/internal/creditor-announcements`;
    url.search = "";
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ proof: await workspaceProof(database), summary }),
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) {
        if (response.status === 404) proofs.delete(database);
        throw unavailable();
      }
      return await response.json();
    } catch {
      throw unavailable();
    }
  }

  return {
    async list(database: string): Promise<PublishedCreditorAnnouncement[]> {
      const parsed = publicRows.safeParse(await read(database, false));
      if (!parsed.success) throw unavailable();
      return parsed.data.map((row) => ({
        ...summaryFields(row),
        category: row.category,
        body_markdown: redactClaimPortalLinks(row.body_markdown),
        pinned: row.pinned,
        version: row.version,
        published_at: row.published_at,
      }));
    },
    async summary(database: string, slug: string): Promise<CreditorAnnouncementSummary | null> {
      const parsed = summaryRows.safeParse(await read(database, true));
      if (!parsed.success) throw unavailable();
      const [row] = parsed.data;
      return row ? { ...summaryFields(row), path: creditorAnnouncementsPath(slug) } : null;
    },
  };
}

export type PublicAnnouncementReader = ReturnType<typeof createPublicAnnouncementReader>;
