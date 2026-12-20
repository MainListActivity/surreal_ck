import { editorZh, type EditorMessages } from "../../../lib/i18n/editor.zh";

export type MenuItem = {
  id: string;
  label: string;
  /** 次要说明：把能力边界写在菜单项旁边，避免用户误解导出格式（JJI-020）。 */
  hint?: string;
  danger?: boolean;
  action: () => void | Promise<void>;
};

export type MenuHandlers = {
  exportCsv: () => void | Promise<void>;
  copyLink?: () => void | Promise<void>;
};

export type CopyLinkEnvironment = {
  href: string;
  writeText?: (value: string) => Promise<void>;
  prompt?: (message: string, defaultValue?: string) => string | null;
  alert?: (message: string) => void;
};

export function workbookPageUrl(href: string): string {
  const url = new URL(href);
  url.search = "";
  url.hash = "";
  return url.toString();
}

export async function copyCurrentWorkbookLink(
  copy: EditorMessages = editorZh,
  environment: CopyLinkEnvironment = {
    href: globalThis.location?.href ?? "",
    writeText: globalThis.navigator?.clipboard?.writeText
      ? (value) => globalThis.navigator.clipboard.writeText(value)
      : undefined,
    prompt: globalThis.prompt,
    alert: globalThis.alert,
  },
): Promise<void> {
  const link = workbookPageUrl(environment.href);
  try {
    if (!environment.writeText) throw new Error("clipboard-unavailable");
    await environment.writeText(link);
    environment.alert?.(copy.browserLinkCopied(link));
  } catch {
    const message = copy.copyLinkFailed;
    if (environment.prompt) {
      environment.prompt(message, link);
    } else {
      environment.alert?.(`${message}\n${link}`);
    }
  }
}

export function buildMenuRegistry(handlers: MenuHandlers, copy: EditorMessages = editorZh): MenuItem[] {
  return [
    {
      id: "export",
      label: copy.exportCsv,
      hint: copy.exportCsvHint,
      action: handlers.exportCsv,
    },
    {
      id: "copyLink",
      label: copy.copyLink,
      action: handlers.copyLink ?? (() => copyCurrentWorkbookLink(copy)),
    },
  ];
}
