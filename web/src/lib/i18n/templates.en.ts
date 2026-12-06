import type { TemplatesMessages } from "./templates.zh";

export const templatesEn = {
  createFailed: "Could not create the workbook. Try again.",
  createDetail: "Could not create the workbook:",
  title: "Create from template",
  intro: "Choose a business template to create a workbook with a predefined structure. Workspace administrators manage the available templates.",
  home: "Back to home",
  initialData: "Initial data",
  includeSample: "Include sample data",
  sampleHelp: "Explore a populated workbook with sample records",
  emptyWorkbook: "Create an empty workbook",
  emptyHelp: "Create only the tables and fields",
  loading: "Loading templates…",
  loadFailed: "Could not load templates. Try again.",
  empty: "There are no templates in this workspace. Administrators can add workbook_template records in the database.",
  creating: "Creating…",
  useTemplate: "Use this template",
  adminRequired: "Admin access required",
  configureRules: "Configure data check rules",
} satisfies TemplatesMessages;
