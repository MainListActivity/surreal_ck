import { editorZh, type EditorMessages } from "../../../lib/i18n/editor.zh";

/**
 * 顶栏右侧菜单项注册表。
 *
 * 除导出外所有 action 仍是 noop：点击仅关闭菜单。导出由调用方注入 handler，
 * 使本模块不依赖 editor store，可在纯 bun 测试中直接构造。
 */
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
};

const noop = () => {};

export function buildMenuRegistry(handlers: MenuHandlers, copy: EditorMessages = editorZh): MenuItem[] {
  return [
    {
      id: "export",
      label: copy.exportCsv,
      hint: copy.exportCsvHint,
      action: handlers.exportCsv,
    },
    { id: "print", label: copy.print, action: noop },
    { id: "copyLink", label: copy.copyLink, action: noop },
    { id: "history", label: copy.versionHistory, action: noop },
    { id: "delete", label: copy.deleteWorkbook, danger: true, action: noop },
  ];
}
