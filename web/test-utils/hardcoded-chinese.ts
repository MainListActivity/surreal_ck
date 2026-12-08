import { readFileSync } from "node:fs";
import { parse } from "svelte/compiler";
import ts from "typescript";

const han = /\p{Script=Han}/u;

export function hardcodedChinese(filename: string, content: string): string[] {
  const violations: string[] = [];
  function record(value: unknown, offset: number) {
    if (typeof value === "string" && han.test(value)) {
      violations.push(`${filename}:${content.slice(0, offset).split("\n").length}: ${value.trim()}`);
    }
  }

  if (filename.endsWith(".svelte")) {
    function visit(node: unknown): void {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (!node || typeof node !== "object") return;
      const fields = node as Record<string, unknown>;
      const offset = typeof fields.start === "number" ? fields.start : 0;
      if (fields.type === "Text") record(fields.data, offset);
      if (fields.type === "Literal") record(fields.value, offset);
      if (fields.type === "Declaration" && fields.property === "content") record(fields.value, offset);
      if (fields.type === "TemplateElement" && fields.value && typeof fields.value === "object" && "cooked" in fields.value) {
        record(fields.value.cooked, offset);
      }
      for (const [key, value] of Object.entries(fields)) {
        if (key !== "metadata" && key !== "loc" && key !== "comments") visit(value);
      }
    }
    const ast = parse(content, { modern: true });
    visit(ast.fragment);
    visit(ast.instance?.content);
    visit(ast.module?.content);
    visit(ast.css);
  } else {
    const source = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) record(node.text, node.getStart(source));
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return violations;
}

export function hardcodedChineseInWebFiles(files: readonly string[]): string[] {
  return files.flatMap(file =>
    hardcodedChinese(file, readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")),
  );
}
