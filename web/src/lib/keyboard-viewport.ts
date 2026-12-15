export function trackKeyboardViewport(node: HTMLElement): { destroy(): void } | undefined {
  const viewport = window.visualViewport;
  if (!viewport) return;

  function clear() {
    node.style.removeProperty("--keyboard-viewport-height");
    node.style.removeProperty("--keyboard-viewport-center");
    node.style.removeProperty("--keyboard-viewport-bottom-inset");
  }

  function update() {
    const layoutHeight = document.documentElement.clientHeight;
    if (!viewport || viewport.scale !== 1 || layoutHeight - viewport.height < 80) {
      clear();
      return;
    }

    node.style.setProperty("--keyboard-viewport-height", `${viewport.height}px`);
    node.style.setProperty("--keyboard-viewport-center", `${viewport.offsetTop + viewport.height / 2}px`);
    node.style.setProperty("--keyboard-viewport-bottom-inset", `${Math.max(0, layoutHeight - viewport.offsetTop - viewport.height)}px`);
  }

  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  update();
  return {
    destroy() {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      clear();
    },
  };
}
