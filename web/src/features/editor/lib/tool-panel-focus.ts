/** 工具面板不是模态窗。只移动进入焦点，内层 Select 优先消费 Escape。 */
export function toolPanelFocus(node: HTMLElement, id: string) {
  let tool = id;
  function enter() {
    if (tool !== "sort" && tool !== "filter") return;
    queueMicrotask(() => {
      if (node.isConnected) node.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus();
    });
  }
  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (node.querySelector('[aria-expanded="true"], [data-state="open"]')) return;
    const trigger = document.querySelector<HTMLButtonElement>(`[data-editor-tool="${tool}"]`);
    if (!trigger) return;
    event.preventDefault();
    event.stopPropagation();
    trigger.click();
    trigger.focus();
  }
  enter();
  node.addEventListener("keydown", escape);
  return {
    update(next: string) { if (tool !== next) { tool = next; enter(); } },
    destroy() { node.removeEventListener("keydown", escape); },
  };
}
