const number = new Intl.NumberFormat("en-US");

export const activityEn: Partial<Record<string, (name: string | undefined, count: number) => string>> = {
  "workbook.create": (name) => name ? `Created workbook “${name}”` : "Created a workbook",
  "workbook.rename": (name) => name ? `Renamed workbook “${name}”` : "Renamed a workbook",
  "workbook.delete": (name) => name ? `Deleted workbook “${name}”` : "Deleted a workbook",
  "workbook.trash": (name) => name ? `Moved workbook “${name}” to trash` : "Moved a workbook to trash",
  "workbook.restore": (name) => name ? `Restored workbook “${name}”` : "Restored a workbook",
  "workbook.delete_permanent": (name) => name ? `Permanently deleted workbook “${name}”` : "Permanently deleted a workbook",
  "sheet.create": (name) => name ? `Created table “${name}”` : "Created a table",
  "sheet.delete": (name) => name ? `Deleted table “${name}”` : "Deleted a table",
  "dashboard.create": (name) => name ? `Created dashboard “${name}”` : "Created a dashboard",
  "dashboard.delete": (name) => name ? `Deleted dashboard “${name}”` : "Deleted a dashboard",
  "field.define": (name) => name ? `Updated field “${name}”` : "Updated a field definition",
  "field.remove": (name) => name ? `Deleted field “${name}”` : "Deleted a field",
  "resource.save": (name) => name ? `Saved resource “${name}”` : "Saved a resource",
  "record.write": (name, count) => `Wrote ${number.format(count)} ${count === 1 ? "record" : "records"}${name ? ` in “${name}”` : ""}`,
  "record.create": (name, count) => `Added ${number.format(count)} ${count === 1 ? "record" : "records"}${name ? ` in “${name}”` : ""}`,
  "record.update": (name, count) => `Updated ${number.format(count)} ${count === 1 ? "record" : "records"}${name ? ` in “${name}”` : ""}`,
  "record.delete": (name, count) => `Deleted ${number.format(count)} ${count === 1 ? "record" : "records"}${name ? ` in “${name}”` : ""}`,
  "ai.write": () => "AI wrote data",
};

export const activityFallbackEn = "Performed an action";
export const activityRelativeEn = { now: "Just now", yesterday: "Yesterday" };
