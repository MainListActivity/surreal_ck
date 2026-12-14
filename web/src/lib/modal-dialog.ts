/**
 * 手写 role="dialog" 弹窗的键盘行为：打开时把焦点移进弹窗、Tab 在弹窗内循环、
 * Esc 关闭、关闭后把焦点还给打开前的元素。bits-ui Dialog 自带这些行为，
 * 这里只给仍用 overlay + div 实现的旧弹窗补齐，不改它们的业务逻辑。
 */
export type ModalDialogOptions = {
  /** 按 Esc 时调用；弹窗忙碌不可关闭时由调用方自行忽略。 */
  onescape?: () => void;
};

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Tab 循环：越过首尾时绕回另一端；不在列表里时回到首个。纯函数便于单测。 */
export function wrapFocusIndex(current: number, count: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return backwards ? count - 1 : 0;
  if (backwards) return current === 0 ? count - 1 : current - 1;
  return current === count - 1 ? 0 : current + 1;
}

export function modalDialog(node: HTMLElement, options: ModalDialogOptions = {}) {
  let current = options;
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const focusables = () =>
    [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);

  if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1");
  queueMicrotask(() => {
    if (node.contains(document.activeElement)) return;
    const first = focusables().find((el) => !el.matches("[aria-label='关闭'], .close, .close-btn"));
    (first ?? node).focus({ preventScroll: true });
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (!current.onescape) return;
      event.stopPropagation();
      event.preventDefault();
      current.onescape();
      return;
    }
    if (event.key !== "Tab") return;
    const items = focusables();
    if (!items.length) {
      event.preventDefault();
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLElement);
    const atEdge = event.shiftKey ? index <= 0 : index === items.length - 1;
    if (!atEdge && index >= 0) return;
    event.preventDefault();
    items[wrapFocusIndex(index, items.length, event.shiftKey)]?.focus();
  }

  node.addEventListener("keydown", onkeydown);
  return {
    update(next: ModalDialogOptions = {}) {
      current = next;
    },
    destroy() {
      node.removeEventListener("keydown", onkeydown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    },
  };
}

// 面板内的点击不应触发外层关闭逻辑，忙碌时点击遮罩也不能退出。
export function handleOverlayClick(
  event: Pick<MouseEvent, "target" | "currentTarget" | "stopPropagation">,
  busy: boolean,
  onclose?: () => void,
): void {
  if (event.target !== event.currentTarget) {
    event.stopPropagation();
    return;
  }
  if (!busy) onclose?.();
}
