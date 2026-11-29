/**
 * 工作簿顶栏协作成员加载（JJI-023）。
 *
 * 只读真实工作区成员（user 表），读不到就显示空列表——顶栏不再出现
 * 与工作区无关的占位头像。
 */
import { loadMembers } from "../../../lib/members-data";
import { getSurreal } from "../../../lib/surreal";
import { toEditorCollaborators, type EditorCollaborator } from "./editor-collaborators";

const state = $state<{
  members: EditorCollaborator[];
  loading: boolean;
  error: string | null;
}>({
  members: [],
  loading: false,
  error: null,
});

/** 读取工作区成员；失败时保持空列表（界面不显示任何头像）。 */
export async function loadEditorCollaborators(): Promise<void> {
  state.loading = true;
  state.error = null;
  try {
    const members = await loadMembers(getSurreal());
    state.members = toEditorCollaborators(members);
  } catch (cause) {
    state.members = [];
    state.error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    state.loading = false;
  }
}

export const editorCollaborators = {
  /** 真实工作区成员；空数组表示没有可显示的协作成员。 */
  get members(): EditorCollaborator[] {
    return state.members;
  },
  get loading(): boolean {
    return state.loading;
  },
  get error(): string | null {
    return state.error;
  },
};
