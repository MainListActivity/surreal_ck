import type {
  CreditorAnnouncementChange,
  CreditorAnnouncementInput,
  CreditorAnnouncementSummary,
  CreditorCaseProgress,
  ManagedCreditorAnnouncement,
  PublishedCreditorAnnouncement,
} from "@surreal-ck/shared/creditor-announcements";
import { apiUrl } from "./api-url";

export { apiUrl as creditorApiUrl };

async function read<T>(path: `/api/${string}`, init: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), init);
  if (response.ok) return await response.json() as T;
  if (response.status === 401) throw new Error("登录已失效，请重新登录");
  const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
  const message = body?.error?.message;
  throw new Error(message && /\p{Script=Han}/u.test(message) ? message : "请求未完成，请稍后重试");
}

const publicPath = (slug: string) => `/api/public/announcements/${encodeURIComponent(slug)}` as const;

export async function fetchPublicAnnouncements(slug: string, signal: AbortSignal) {
  const { announcements } = await read<{ announcements: PublishedCreditorAnnouncement[] }>(
    publicPath(slug), { signal, credentials: "omit", referrerPolicy: "no-referrer" },
  );
  return announcements;
}

export async function fetchPublicAnnouncementSummary(slug: string, signal: AbortSignal) {
  const { announcement } = await read<{ announcement: CreditorAnnouncementSummary | null }>(
    `${publicPath(slug)}?summary=1`, { signal, credentials: "omit", referrerPolicy: "no-referrer" },
  );
  return announcement;
}

export function createCreditorAnnouncementsApi(slug: string) {
  const path = `/api/workspaces/${encodeURIComponent(slug)}/creditor-announcements` as const;
  async function member<T>(suffix: string, body?: object, signal?: AbortSignal) {
    const { getToken } = await import("./auth");
    const token = getToken();
    if (!token) throw new Error("请先登录工作区");
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (body) headers.set("content-type", "application/json");
    return read<T>(`${path}${suffix}`, { headers, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal });
  }
  return {
    list: async () => (await member<{ announcements: ManagedCreditorAnnouncement[] }>("")).announcements,
    progress: async (signal?: AbortSignal) => (await member<{ progress: CreditorCaseProgress }>("/progress", undefined, signal)).progress,
    create: async (content: CreditorAnnouncementInput) =>
      (await member<{ announcement: ManagedCreditorAnnouncement }>("", content)).announcement,
    change: async (row: ManagedCreditorAnnouncement, change: CreditorAnnouncementChange) =>
      (await member<{ announcement: ManagedCreditorAnnouncement }>(`/${encodeURIComponent(row.id)}/actions`, {
        expected_updated_at: row.updated_at, change,
      })).announcement,
  };
}
