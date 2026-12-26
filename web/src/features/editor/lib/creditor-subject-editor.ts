import { isEnterKeyValue, isTab, type EditorBase, type TextEditor } from "@revolist/revogrid";
import { professionalEntryOptions, professionalEntryValue, professionalOptionLabel } from "../../../lib/professional-field-label";
import type { Locale } from "../../../lib/i18n/locale";

type EditorColumn = ConstructorParameters<typeof TextEditor>[0];
type EditorSave = NonNullable<ConstructorParameters<typeof TextEditor>[1]>;
type EditorRender = Parameters<TextEditor["render"]>;

export function createCreditorSubjectEditor(language: Locale, label: string) {
  return class CreditorSubjectEditor implements EditorBase {
    editCell?: TextEditor["editCell"];
    private input: HTMLSelectElement | null = null;
    private original: unknown;
    private initial = "";

    constructor(_column: EditorColumn, private readonly save: EditorSave) {}

    componentDidRender() { this.input?.focus(); }
    beforeDisconnect() { this.input?.blur(); }

    getValue(): unknown {
      const value = this.input?.value ?? this.initial;
      // Opening or saving an unchanged historical person must never rewrite the stored enum.
      return value === this.initial ? this.original : value;
    }

    render(h: EditorRender[0]) {
      const cell = this.editCell;
      this.original = cell?.model?.[cell.prop] ?? cell?.val;
      const initial = professionalEntryValue("creditor_roster", "subject_type", String(this.original ?? ""));
      const choices = professionalEntryOptions("creditor_roster", "subject_type", undefined);
      this.initial = choices.includes(initial) ? initial : "";
      return h("select", {
        "aria-label": label,
        value: this.initial,
        ref: (el: HTMLSelectElement | null) => { this.input = el; },
        onKeyDown: (event: KeyboardEvent) => {
          if ((isEnterKeyValue(event.key) || isTab(event.key)) && !event.isComposing) {
            this.beforeDisconnect();
            this.save(this.getValue(), isTab(event.key));
          }
        },
      }, [
        ...(!this.initial ? [h("option", { value: "", disabled: true, selected: true }, "—")] : []),
        ...choices.map(value => h("option", { value, selected: value === this.initial },
          professionalOptionLabel("creditor_roster", "subject_type", value, language))),
      ]);
    }
  };
}
