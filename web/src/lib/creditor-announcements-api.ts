import type {
  CreditorAnnouncementChange,
  CreditorAnnouncementInput,
  CreditorAnnouncementSummary,
  CreditorCaseProgress,
  ManagedCreditorAnnouncement,
  PublishedCreditorAnnouncement,
} from "@surreal-ck/shared/creditor-announcements";
import { getToken } from "./auth";

export function creditorApiUrl(path: `/api/${string}`, baseUrl = import.meta.env.VITE_API_BASE_URL ?? ""): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  return `${base.endsWith("/api") ? base.slice(0, -4) : base}${path}`;
}

async function read<T>(path: `/api/${string}`, init: RequestInit): Promise<T> {
  const response = await fetch(creditorApiUrl(path), init);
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
  function member<T>(suffix: string, body?: object) {
    const token = getToken();
    if (!token) throw new Error("请先登录工作区");
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (body) headers.set("content-type", "application/json");
    return read<T>(`${path}${suffix}`, { headers, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined });
  }
  return {
    list: async () => (await member<{ announcements: ManagedCreditorAnnouncement[] }>("")).announcements,
    progress: async () => (await member<{ progress: CreditorCaseProgress }>("/progress")).progress,
    create: async (content: CreditorAnnouncementInput) =>
      (await member<{ announcement: ManagedCreditorAnnouncement }>("", content)).announcement,
    change: async (row: ManagedCreditorAnnouncement, change: CreditorAnnouncementChange) =>
      (await member<{ announcement: ManagedCreditorAnnouncement }>(`/${encodeURIComponent(row.id)}/actions`, {
        expected_updated_at: row.updated_at, change,
      })).announcement,
  };
}
