export type OfficeRiskType = "missing-material" | "due-within-seven-days" | "amount-anomaly" | "statutory-deadline";

export function officeRiskType(value: unknown): OfficeRiskType | null {
  switch (value) {
    case "missing-material":
    case "due-within-seven-days":
    case "amount-anomaly":
    case "statutory-deadline": return value;
    default: return null;
  }
}
