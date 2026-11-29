import type { TokenUserClaims } from "./auth";

type DisplayNameSource = Omit<TokenUserClaims, "subject" | "email"> & {
  displayName?: string | null;
  email?: string | null;
};

export function editableDisplayName(value: string | null | undefined): string {
  const name = value?.trim() ?? "";
  return /[^\s@]+@[^\s@]+/u.test(name) ? "" : name;
}

export function deriveDisplayName(user: DisplayNameSource | null, fallback = "用户"): string {
  const emailPrefix = user?.email?.trim().match(/^([^\s@]+)@[^\s@]+$/u)?.[1];
  return editableDisplayName(user?.oidcDisplayName)
    || editableDisplayName(user?.name)
    || editableDisplayName(user?.displayName)
    || emailPrefix
    || fallback;
}

/** 工作区里保存的昵称优先显示，邮箱占位值沿用统一的默认名。 */
export function currentUserDisplayName(user: DisplayNameSource | null, fallback = "用户"): string {
  return editableDisplayName(user?.displayName) || deriveDisplayName(user, fallback);
}
