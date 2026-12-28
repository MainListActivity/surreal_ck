import { expect, test } from "bun:test";
import { createCreditorSubjectEditor } from "./creditor-subject-editor";

test("网格名册主体选择只显示企业与个人，不自动改写历史个人", () => {
  for (const language of ["zh", "en"] as const) {
    const Editor = createCreditorSubjectEditor(language, "type");
    const editor = new Editor({} as never, () => {});
    editor.editCell = { prop: "subject_type", val: "individual", model: { subject_type: "individual" } } as never;
    const options: Array<{ value: string; text: string }> = [];
    let selectProps: Record<string, unknown> = {};
    editor.render(((tag: string, attributes: Record<string, unknown>, children: unknown) => {
      if (tag === "select") selectProps = attributes;
      if (tag === "option") options.push({ value: String(attributes.value), text: String(children) });
      return undefined;
    }) as never);
    expect(options).toEqual(language === "zh"
      ? [{ value: "enterprise", text: "企业" }, { value: "person", text: "个人" }]
      : [{ value: "enterprise", text: "Organization" }, { value: "person", text: "Person" }]);
    expect(selectProps.value).toBe("person");
    const input = { value: "person", blur() {} };
    (selectProps.ref as (el: unknown) => void)(input);
    expect(editor.getValue()).toBe("individual");
    input.value = "enterprise";
    expect(editor.getValue()).toBe("enterprise");
  }
});
