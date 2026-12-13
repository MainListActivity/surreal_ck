// Only the pinned Vite transform changes in #847. Rebase its emitted hints
// onto the production asset graph. Never run a PR checkout with a QA session.
export function preview(html: string, built: string, home: string, editor: string) {
  const old = /for \(const file of (\["assets\/[^\]]+\])\) \{/u;
  const patch = /const hints = (\["assets\/[^\]]+\]);\s*const screens = (\{[^}]+\});[^<]+?for \(const file of hints\) \{/u.exec(built);
  const hints = old.exec(html)?.[1];
  if (!patch || !hints || !/^assets\/WorkspaceScreen-[\w-]+\.js$/u.test(home)
    || !/^assets\/EditorScreen-[\w-]+\.js$/u.test(editor)) throw Error("preview mismatch");
  return html.replace(old, () => patch[0].replace(patch[1]!, hints).replace(patch[2]!, JSON.stringify({ home, editor })));
}

// Vite also inserts modulepreloads during dynamic import. Only links before
// the first stylesheet belong to the synchronous HTML startup transform.
export function earlyScreens(): string[] {
  const css = document.head.querySelector('link[rel="stylesheet"]');
  if (!css) throw Error("missing stylesheet");
  return [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')]
    .filter(link => link.compareDocumentPosition(css) & Node.DOCUMENT_POSITION_FOLLOWING)
    .flatMap(link => link.href.match(/\/(EditorScreen|WorkspaceScreen)-/u)?.[1] ?? []);
}
